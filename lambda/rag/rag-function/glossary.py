"""社内の用語集を質問に照合する（AI を使わない）。

WHY(2026-11-13): A2（使い続けない主因）で、社内の呼び名・機種コード・略号が文脈として読めず
答えを外した例が 6 組あった（docs/decisions-2026-11-12-issue-focus.md 10 章 順 3）。
質問に出た語の説明を回答の文脈に「資料ではない補足」として足し、必要なら正式な表記を検索語に足す。

- 用語集の中身は社内データなので Git に置かない。S3（GLOSSARY_BUCKET / GLOSSARY_KEY）から読む。
  どちらかが空なら完全に無効（S3 にも触らない）。
- 形式: {"version": str, "entries": [{"id": str, "terms": [str, ...], "kind": str, "description": str}]}
  terms の先頭を正式表記とする。
- 照合の規則は question_model と同じ: NFKC・小文字化、長い語を先に当てる、
  前後が同じ種類の文字（英数字どうし・カタカナどうし）なら単語の一部とみなして当てない。
- 2 文字未満の語は当てない（誤検知を避ける）。
"""
import json
import os
import re
import threading
import time
import unicodedata

GLOSSARY_BUCKET = os.environ.get('GLOSSARY_BUCKET', '').strip()
GLOSSARY_KEY = os.environ.get('GLOSSARY_KEY', '').strip()
GLOSSARY_EXPAND_QUERY = os.environ.get('GLOSSARY_EXPAND_QUERY', 'false').strip().lower() == 'true'
MAX_MATCHES = 5
MAX_EXPANSION_TERMS = 3
MIN_ALIAS_CHARS = 2
MAX_DESCRIPTION_CHARS = 400
MAX_ENTRIES = 2000
MAX_QUESTION_CHARS = 12000
# The optional S3 lookup should not consume the response budget. The app uses
# these limits with optional_feature_budget_allows before permitting a cold read.
S3_CONNECT_TIMEOUT_SECONDS = 1
S3_READ_TIMEOUT_SECONDS = 2
S3_MAX_ATTEMPTS = 1
GLOSSARY_RETRY_INTERVAL_SECONDS = 30

_LATIN = re.compile(r'[0-9a-z]')
# WHY: 中黒（・ U+30FB）は語の区切りに使うので同じ種類に含めない（含めると「ボックス・ケース」の「ボックス」が当たらない）。
_KATAKANA = re.compile(r'[ァ-ヺー-ヿ]')

_cache = {'loaded': False, 'version': None, 'aliases': []}
_load_lock = threading.Lock()


def enabled() -> bool:
    return bool(GLOSSARY_BUCKET and GLOSSARY_KEY)


def _normalize(value: str) -> str:
    return unicodedata.normalize('NFKC', str(value or '')).casefold()


def _same_class(alias_char: str, neighbour: str) -> bool:
    for pattern in (_LATIN, _KATAKANA):
        if pattern.fullmatch(alias_char) and pattern.fullmatch(neighbour):
            return True
    return False


def parse_glossary(document: dict) -> tuple:
    """用語集の JSON を検査し、(version, 長い順の [(alias, entry)]) を返す。不正な項目は捨てる。"""
    if not isinstance(document, dict) or not isinstance(document.get('entries'), list):
        raise ValueError('glossary must be an object with entries')
    aliases = []
    for raw in document['entries'][:MAX_ENTRIES]:
        if not isinstance(raw, dict):
            continue
        terms = [t.strip() for t in raw.get('terms') or [] if isinstance(t, str) and t.strip()]
        description = raw.get('description')
        if not terms or not isinstance(description, str) or not description.strip():
            continue
        entry = {
            'id': str(raw.get('id') or '')[:40],
            'term': terms[0][:80],
            'kind': str(raw.get('kind') or '')[:40],
            'description': description.strip()[:MAX_DESCRIPTION_CHARS],
        }
        for term in terms:
            alias = _normalize(term)
            if len(alias) >= MIN_ALIAS_CHARS:
                aliases.append((alias, entry))
    aliases.sort(key=lambda pair: len(pair[0]), reverse=True)
    return str(document.get('version') or '')[:80], aliases


def _s3_client():
    """用語集の読み取り専用の S3 クライアントを作る（短いタイムアウト・再試行なし）。

    WHY: 設定のキー名の誤りは偽物のクライアントでは見つからないため、実物の boto3 で確かめられるように関数に分ける。
    """
    import boto3
    from botocore.config import Config

    return boto3.client(
        's3',
        config=Config(
            connect_timeout=S3_CONNECT_TIMEOUT_SECONDS,
            read_timeout=S3_READ_TIMEOUT_SECONDS,
            retries={'total_max_attempts': S3_MAX_ATTEMPTS},
        ),
    )


def _load(s3_client=None, allow_s3_read=True):
    if _cache['loaded']:
        return _cache
    if not enabled():
        return _cache
    if not allow_s3_read:
        return _cache

    if not _load_lock.acquire(blocking=False):
        return _cache
    try:
        if _cache['loaded']:
            return _cache
        now = time.monotonic()
        if now < _cache.get('retry_after', 0):
            return _cache

        try:
            if s3_client is None:
                s3_client = _s3_client()
            response = s3_client.get_object(Bucket=GLOSSARY_BUCKET, Key=GLOSSARY_KEY)
            body_stream = response['Body']
            try:
                body = body_stream.read()
            finally:
                close = getattr(body_stream, 'close', None)
                if callable(close):
                    close()
        except Exception as exc:  # noqa: BLE001 - 用語集が読めなくても回答は止めない
            # Keep the cache cold after transport/authorization failures so a later
            # request can recover, while serializing and rate limiting retries.
            _cache['retry_after'] = time.monotonic() + GLOSSARY_RETRY_INTERVAL_SECONDS
            # WHY: 一時的な失敗か、直すまで読まない失敗かを運用で見分けるため、再試行の扱いをログに出す。
            print(f'[rag] glossary load_failed error_type={type(exc).__name__} '
                  f'retry_in={GLOSSARY_RETRY_INTERVAL_SECONDS}s')
            return _cache

        try:
            version, aliases = parse_glossary(json.loads(body.decode('utf-8')))
        except Exception as exc:  # noqa: BLE001 - invalid payloads remain negatively cached
            _cache['loaded'] = True
            print(f'[rag] glossary load_failed error_type={type(exc).__name__} retry_in=permanent')
            return _cache

        _cache['version'], _cache['aliases'] = version, aliases
        _cache['loaded'] = True
        _cache.pop('retry_after', None)
        print(f'[rag] glossary loaded version={version} aliases={len(aliases)}')
    finally:
        _load_lock.release()
    return _cache


def match(question, s3_client=None, aliases=None, allow_s3_read=True) -> list:
    """質問に出た用語集の項目を、出現順に最大 MAX_MATCHES 件返す（同じ項目は 1 回）。"""
    if aliases is None:
        if not enabled():
            return []
        aliases = _load(s3_client, allow_s3_read=allow_s3_read)['aliases']
    text = _normalize(question)[:MAX_QUESTION_CHARS]
    if not text or not aliases:
        return []
    taken = [False] * len(text)
    found = []
    for alias, entry in aliases:
        start = text.find(alias)
        while start != -1:
            end = start + len(alias)
            before = text[start - 1] if start > 0 else ''
            after = text[end] if end < len(text) else ''
            boundary_ok = not (before and _same_class(alias[0], before)) and not (
                after and _same_class(alias[-1], after))
            if boundary_ok and not any(taken[start:end]):
                for i in range(start, end):
                    taken[i] = True
                found.append((start, entry))
                break
            start = text.find(alias, start + 1)
    found.sort(key=lambda pair: pair[0])
    result, seen = [], set()
    for _, entry in found:
        # WHY: id 未設定（空文字）の項目どうしを同一視しないよう、項目の同一性で重複を除く。
        if id(entry) in seen:
            continue
        seen.add(id(entry))
        result.append(entry)
        if len(result) >= MAX_MATCHES:
            break
    return result


def expand_query(search_query: str, entries: list) -> str:
    """正式表記が検索語に無ければ足す（最大 MAX_EXPANSION_TERMS 語）。GLOSSARY_EXPAND_QUERY=true のときだけ。"""
    if not GLOSSARY_EXPAND_QUERY or not entries:
        return search_query
    normalized = _normalize(search_query)
    extra = []
    for entry in entries:
        if _normalize(entry['term']) not in normalized and entry['term'] not in extra:
            extra.append(entry['term'])
        if len(extra) >= MAX_EXPANSION_TERMS:
            break
    return f"{search_query} {' '.join(extra)}" if extra else search_query


def prompt_block(entries: list) -> str:
    """回答の文脈に足す用語の補足。資料ではないことを明示する。"""
    if not entries:
        return ''
    payload = json.dumps(
        [{'用語': e['term'], '種類': e['kind'], '意味': e['description']} for e in entries],
        ensure_ascii=False, separators=(',', ':'),
    ).replace('<', r'\u003c').replace('>', r'\u003e').replace('&', r'\u0026')
    return '【社内の用語集（質問中の用語の意味。資料ではない）】\n' + payload


def trace(entries: list) -> dict:
    """検索トレース用（項目 ID と版だけ。説明文は残さない）。"""
    return {
        'enabled': enabled(),
        'version': _cache.get('version'),
        'matchedIds': [e['id'] for e in entries],
        'expandQuery': GLOSSARY_EXPAND_QUERY,
    }
