#!/usr/bin/env python3
"""ノウハウ改善ループが回っているかを、週ごとに件数で数える（読み取り専用）。

入力（すべて読み取りのみ。Scan は使わない）:
  --chatlogs FILE          chatlogs 行の JSON Lines（管理者が書き出したもの）
  --dynamodb-table NAME    chatlogs を日別 GSI metricDayShard-timestamp-index から Query で読む。
                           --since / --until（JST の YYYY-MM-DD、両方必須）と --max-rows で範囲を絞る
  --ledger FILE            CommonKnowledge 台帳の書き出し。各行に "kind": "candidate" か "event"
  --rewrite-logs FILE      CloudWatch Logs の knowhow_rewrite 行（JSON Lines）
  --loop-start YYYY-MM-DD  この日（JST）以降を試行期間として数える（既定: 全期間）
  --json                   表の代わりに JSON を出す

出力は件数と knowledgeId だけ。質問文・利用者 ID・メッセージ ID は出さない。利用者 ID と質問文は
ソルト付きハッシュにして照合にだけ使う（ソルトは環境変数 LOOP_METRICS_SALT）。
エラーメッセージに行の内容を含めない。

指標の定義は docs/features/development/knowhow-loop-verification.md を正本とする。
"""
import argparse
import hashlib
import json
import os
import re
import sys
import unicodedata
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone

JST = timezone(timedelta(hours=9))
REASK_WINDOW = timedelta(days=14)
DEFAULT_MAX_ROWS = 200_000
MAX_DYNAMO_DAYS = 120
DEFAULT_SHARDS = 10
CHATLOG_INDEX = 'metricDayShard-timestamp-index'
UNANSWERED_RESPONSE = 'not_found'
ANSWERED_RESPONSE_TYPES = frozenset({'pages'})
REWRITE_EVENT = 'knowhow_rewrite'
UNANSWERED_INTAKE = frozenset({'not_found', 'feedback_bad'})
AI_PROPOSAL_SOURCE = 'ai_proposal'
KNOWLEDGE_ID = re.compile(r'KH-[A-Z0-9-]*[A-Z0-9]')
SOURCE_CARD = re.compile(r'/(KH-[A-Z0-9-]*[A-Z0-9])\.md$')
PUNCTUATION = re.compile(r'[\s　。、，．,.!！?？「」『』（）()\[\]【】:：;；~〜・"\'`]+')
COLUMNS = (
    ('week', '週（JST 月曜）'),
    ('unanswered', '未回答'),
    ('candidate_linked', '候補（未回答由来）'),
    ('candidate_unknown', '候補（由来不明）'),
    ('candidate_matched', '候補（未回答と照合）'),
    ('yes', 'Yes（作業版保存）'),
    ('no', 'No（却下）'),
    ('ai_decided', 'AI案由来の判断（Yes/No）'),
    ('generated', 'AI案 成功'),
    ('regenerated', 'AI案 作り直し（2回目以降）'),
    ('instructed', 'うち指示付き'),
    ('generation_failed', 'AI案 失敗・拒否'),
    ('published', '公開（枚）'),
    ('withdrawn', '停止（枚）'),
    ('reasks', '再質問あり'),
    ('answered', '再質問で答えられた'),
    ('answered_rate', '答えられた率'),
    ('linked_rate', 'ループ公開カードで答えた率'),
)


def parse_time(value):
    """ISO 文字列・CloudWatch の @timestamp・エポック秒を UTC の aware datetime にする。読めなければ None。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc)
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith('Z'):
        text = text[:-1] + '+00:00'
    if ' ' in text and 'T' not in text:
        text = text.replace(' ', 'T', 1)
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def week_start(moment):
    """JST の月曜日（ISO 日付文字列）。"""
    local = moment.astimezone(JST).date()
    return (local - timedelta(days=local.weekday())).isoformat()


def keyed(value, salt):
    return hashlib.sha256(f'{salt}\x1f{value}'.encode('utf-8')).hexdigest()[:16]


def question_key(text):
    """表記ゆれ（全半角・大小・空白・句読点）を消した質問の指紋。質問文は保持しない。"""
    normalized = PUNCTUATION.sub('', unicodedata.normalize('NFKC', text or '').lower())
    return hashlib.sha256(normalized.encode('utf-8')).hexdigest()[:16] if normalized else None


def _knowledge_ids(node):
    if isinstance(node, dict):
        for key, value in node.items():
            if key == 'knowledgeId' and isinstance(value, str):
                yield value
            elif key == 'sourceUri' and isinstance(value, str):
                match = SOURCE_CARD.search(value)
                if match:
                    yield match.group(1)
            elif key == 'knowhowCardIds' and isinstance(value, list):
                # G10: 通常チャットの回答が使ったカードの ID（ID だけが入っている）
                yield from (item for item in value if isinstance(item, str))
            else:
                yield from _knowledge_ids(value)
    elif isinstance(node, list):
        for item in node:
            yield from _knowledge_ids(item)


def chat_record(raw, salt):
    """chatlogs 1 行を照合用の最小形にする。役割・時刻が読めない行と削除済みの行は捨てる。"""
    moment = parse_time(raw.get('timestamp'))
    role = raw.get('role')
    if moment is None or role not in ('user', 'assistant') or raw.get('deleted') is True:
        return None
    return {
        'session': str(raw.get('sessionId') or ''),
        'message': str(raw.get('messageId') or ''),
        'user': keyed(str(raw.get('userId') or ''), salt),
        'role': role,
        'at': moment,
        'responseType': raw.get('responseType'),
        'feedback': raw.get('feedback'),
        'question': question_key(raw.get('content')) if role == 'user' else None,
        'cards': frozenset(_knowledge_ids({'knowhow': raw.get('knowhow'),
                                           'sourceDocuments': raw.get('sourceDocuments'),
                                           'knowhowCardIds': raw.get('knowhowCardIds')})),
    }


def dedupe_chat(records):
    seen, unique = set(), []
    for record in records:
        key = (record['session'], record['message'], record['role'])
        if key not in seen:
            seen.add(key)
            unique.append(record)
    return unique


def is_unanswered(record):
    return record['role'] == 'assistant' and (
        record['responseType'] == UNANSWERED_RESPONSE or record['feedback'] == 'bad')


def is_answered(record):
    return (record['role'] == 'assistant' and record['responseType'] in ANSWERED_RESPONSE_TYPES
            and record['feedback'] != 'bad')


def _previous_user(session_rows, at):
    previous = [row for row in session_rows if row['role'] == 'user' and row['at'] < at]
    return previous[-1] if previous else None


def _first_reply(session_rows, at):
    replies = [row for row in session_rows if row['role'] == 'assistant' and row['at'] > at]
    return replies[0] if replies else None


def reask_outcomes(records, published_at):
    """未回答の各回答について、直前の質問が 14 日以内に同じ利用者から再び来たかを調べる。

    答えられた = 再質問の回答が pages で、👎 でない。
    ループ経由 = 答えられた上で、回答が引用したカードが試行期間中にループで公開されたもの。
    """
    by_session = defaultdict(list)
    by_question = defaultdict(list)
    for record in sorted(records, key=lambda row: row['at']):
        by_session[record['session']].append(record)
        if record['role'] == 'user' and record['question']:
            by_question[(record['user'], record['question'])].append(record)
    outcomes = []
    for unanswered in (row for row in records if is_unanswered(row)):
        previous = _previous_user(by_session[unanswered['session']], unanswered['at'])
        if previous is None or previous['question'] is None:
            continue
        again = next((row for row in by_question[(previous['user'], previous['question'])]
                      if unanswered['at'] < row['at'] <= unanswered['at'] + REASK_WINDOW), None)
        outcome = {'week': week_start(unanswered['at']), 'at': unanswered['at'],
                   'reasked': again is not None, 'answered': False, 'linked': False}
        if again is not None:
            reply = _first_reply(by_session[again['session']], again['at'])
            answered = reply is not None and is_answered(reply)
            linked = answered and any(card in published_at and published_at[card] <= reply['at']
                                      for card in reply['cards'])
            outcome = {**outcome, 'answered': answered, 'linked': linked}
        outcomes.append(outcome)
    return outcomes


def origin_hash(message_id):
    """候補の originRef（未回答の回答の messageId の SHA-256 16 進）。アプリ側の値と同じ式。"""
    return hashlib.sha256(message_id.encode('utf-8')).hexdigest()


def _origin_id(row):
    """台帳の候補の originRef は {id, revision} の形。旧形式の文字列も読む。"""
    ref = row.get('originRef')
    if isinstance(ref, dict):
        ref = ref.get('id')
    return ref if isinstance(ref, str) else None


def _in_loop(moment, loop_start):
    return loop_start is None or moment.astimezone(JST).date() >= loop_start


def ledger_facts(rows, loop_start):
    """台帳の行から、週別の候補・Yes/No・公開・停止と、公開カードの初回時刻を取り出す。"""
    facts = {'candidates': [], 'yes': [], 'no': [], 'ai_decided': [], 'sourced': 0, 'decisions': 0,
             'published': [], 'withdrawn': [], 'published_at': {}}
    for row in rows:
        kind = row.get('kind')
        if kind == 'candidate':
            moment = parse_time(row.get('submittedAt'))
            if moment is not None and _in_loop(moment, loop_start):
                facts['candidates'].append((moment, row.get('intakeKind'), _origin_id(row)))
        elif kind == 'event':
            _add_event_fact(facts, row, loop_start)
    return facts


def _add_event_fact(facts, row, loop_start):
    moment = parse_time(row.get('at'))
    result = row.get('result') or {}
    if moment is None or not isinstance(result, dict) or not _in_loop(moment, loop_start):
        return
    target = str(row.get('target') or '')
    decision = None
    if row.get('role') == 'edit' and result.get('state') == 'rejected':
        decision = 'no'
    elif row.get('role') == 'edit' and 'workingRevision' in result:
        decision = 'yes'
    if decision:
        facts[decision].append(moment)
        facts['decisions'] += 1
        facts['sourced'] += int('source' in row)
        if row.get('source') == AI_PROPOSAL_SOURCE:
            facts['ai_decided'].append(moment)
    elif row.get('role') == 'publish' and isinstance(result.get('knowledgeId'), str):
        bucket = 'withdrawn' if target.startswith('withdrawal:') else 'published'
        facts[bucket].append((moment, result['knowledgeId']))
        if bucket == 'published':
            known = facts['published_at'].get(result['knowledgeId'])
            facts['published_at'][result['knowledgeId']] = min(known, moment) if known else moment


def rewrite_facts(rows, loop_start):
    facts = {'generated': [], 'regenerated': [], 'instructed': [], 'failed': []}
    for raw in rows:
        row = _unwrap(raw)
        moment = parse_time(row.get('timestamp') or row.get('@timestamp'))
        if row.get('event') != REWRITE_EVENT or moment is None or not _in_loop(moment, loop_start):
            continue
        if row.get('stage') == 'validate' and row.get('status') == 'ok':
            facts['generated'].append(moment)
            # 旧い行には attempt / hasInstruction が無い。無ければ初回・指示なしとして数える
            attempt = row.get('attempt')
            if isinstance(attempt, int) and not isinstance(attempt, bool) and attempt >= 2:
                facts['regenerated'].append(moment)
            if row.get('hasInstruction') is True:
                facts['instructed'].append(moment)
        elif row.get('status') in {'rejected', 'throttled', 'timeout', 'error'}:
            facts['failed'].append(moment)
    return facts


def _rate(numerator, denominator):
    return round(100 * numerator / denominator, 1) if denominator else None


_COUNT_KEYS = ('unanswered', 'candidate_linked', 'candidate_unknown', 'candidate_matched', 'yes', 'no',
               'ai_decided', 'generated', 'regenerated', 'instructed', 'generation_failed', 'published',
               'withdrawn', 'reasks', 'answered', 'linked')


def weekly_rows(chat, ledger, rewrites):
    """週別の表と合計行。合計の公開・停止は週の和ではなく knowledgeId の重複を除いた枚数。"""
    weeks = defaultdict(lambda: defaultdict(int))
    for moment, intake, origin in ledger['candidates']:
        week = weeks[week_start(moment)]
        if intake in UNANSWERED_INTAKE:
            week['candidate_linked'] += 1
            week['candidate_matched'] += int(origin in chat['origins'])
        else:
            week['candidate_unknown'] += 1
    for key, bucket in (('yes', ledger['yes']), ('no', ledger['no']), ('ai_decided', ledger['ai_decided']),
                        ('generated', rewrites['generated']), ('regenerated', rewrites['regenerated']),
                        ('instructed', rewrites['instructed']), ('generation_failed', rewrites['failed'])):
        for moment in bucket:
            weeks[week_start(moment)][key] += 1
    for outcome in chat['outcomes']:
        counts = weeks[outcome['week']]
        counts['unanswered'] += 1
        counts['reasks'] += int(outcome['reasked'])
        counts['answered'] += int(outcome['answered'])
        counts['linked'] += int(outcome['linked'])
    for key, bucket in (('published', ledger['published']), ('withdrawn', ledger['withdrawn'])):
        per_week = defaultdict(set)
        for moment, card in bucket:
            per_week[week_start(moment)].add(card)
        for week, cards in per_week.items():
            weeks[week][key] = len(cards)
    table = [_finish_row(week, weeks[week]) for week in sorted(weeks)]
    total = {key: sum(row[key] for row in table) for key in _COUNT_KEYS}
    total['published'] = len({card for _, card in ledger['published']})
    total['withdrawn'] = len({card for _, card in ledger['withdrawn']})
    return table, _finish_row('合計', total)


def _finish_row(week, counts):
    row = {'week': week, **{key: counts.get(key, 0) for key in _COUNT_KEYS}}
    row['answered_rate'] = _rate(row['answered'], row['reasks'])
    row['linked_rate'] = _rate(row['linked'], row['reasks'])
    return row


def notes_for(args, ledger_given, rewrite_given, table_total, ledger):
    notes = []
    if not ledger_given:
        notes.append('--ledger 未指定: 候補・Yes/No・公開・停止は数えていない')
    if not rewrite_given:
        notes.append('--rewrite-logs 未指定: AI案の生成回数は数えていない')
    if ledger['candidates'] and table_total['candidate_linked'] == 0:
        notes.append('候補に由来（intakeKind = not_found / feedback_bad）が無い: 未回答からの候補化は計測できない')
    if ledger['candidates'] and table_total['candidate_unknown'] > 0:
        notes.append('由来（intakeKind）が無い候補がある: 旧い記録。未回答由来かは判定できない')
    if ledger['decisions'] and not ledger['sourced']:
        notes.append('判断（Yes/No）に由来（source）が無い: AI案由来かは区別できない')
    if args.loop_start is None:
        notes.append('--loop-start 未指定: 試行前の公開もループ公開として数えている')
    return notes


def build_report(chat_raw, ledger_rows, rewrite_rows, salt, loop_start=None):
    """入力の行（dict の列）から表と注記を作る。出力に入るのは件数・週・knowledgeId だけ。"""
    records = dedupe_chat(r for r in (chat_record(raw, salt) for raw in chat_raw) if r is not None)
    ledger = ledger_facts(ledger_rows, loop_start)
    outcomes = reask_outcomes(records, ledger['published_at'])
    outcomes = [o for o in outcomes if _in_loop(o['at'], loop_start)]
    chat = {'outcomes': outcomes, 'origins': {origin_hash(row['message']) for row in records
                                              if is_unanswered(row) and row['message']}}
    rewrites = rewrite_facts(rewrite_rows, loop_start)
    weeks, total = weekly_rows(chat, ledger, rewrites)
    return {'weeks': weeks, 'total': total,
            'loopStart': loop_start.isoformat() if loop_start else None,
            'chatRecords': len(records), 'ledgerRows': len(ledger_rows), 'rewriteRows': len(rewrite_rows)}


def render_markdown(report):
    header = '| ' + ' | '.join(label for _, label in COLUMNS) + ' |'
    divider = '|' + '---|' * len(COLUMNS)
    lines = [header, divider]
    for row in [*report['weeks'], report['total']]:
        lines.append('| ' + ' | '.join(_cell(row[key]) for key, _ in COLUMNS) + ' |')
    return '\n'.join(lines)


def _cell(value):
    if value is None:
        return '-'
    if isinstance(value, float):
        return f'{value:.1f}%'
    return str(value)


def read_jsonl(path):
    with open(path, encoding='utf-8') as handle:
        for number, line in enumerate(handle, start=1):
            text = line.strip()
            if not text:
                continue
            try:
                row = json.loads(text)
            except json.JSONDecodeError:
                raise ValueError(f'{path}:{number} は JSON Lines として読めません（内容は表示しません）') from None
            if isinstance(row, dict):
                yield _unwrap(row)


def _unwrap(row):
    """CloudWatch Logs の書き出しは message の中に JSON が入る。その中身を行として使う。"""
    message = row.get('message')
    if isinstance(message, str) and message.lstrip().startswith('{'):
        try:
            inner = json.loads(message)
        except json.JSONDecodeError:
            return row
        if isinstance(inner, dict):
            return {**row, **inner}
    return row


def iter_chatlog_items(table, since, until, shards, max_rows):
    """日別 GSI の全シャードを Query する（Scan はしない）。行数の上限を超えたら止める。"""
    count = 0
    day = since
    while day <= until:
        for shard in range(shards):
            kwargs = {
                'IndexName': CHATLOG_INDEX,
                'KeyConditionExpression': '#shard = :shard',
                'FilterExpression': 'attribute_not_exists(#deleted) OR #deleted = :false',
                'ExpressionAttributeNames': {'#shard': 'metricDayShard', '#deleted': 'deleted'},
                'ExpressionAttributeValues': {':shard': f'{day.isoformat()}#{shard}', ':false': False},
            }
            while True:
                page = table.query(**kwargs)
                for item in page.get('Items', []):
                    count += 1
                    if count > max_rows:
                        raise ValueError('--max-rows を超えました。--since / --until の範囲を狭めてください')
                    yield item
                last = page.get('LastEvaluatedKey')
                if not last:
                    break
                kwargs['ExclusiveStartKey'] = last
        day += timedelta(days=1)


def _parse_day(value):
    return date.fromisoformat(value)


def _dynamo_rows(args):
    if not (args.since and args.until):
        raise ValueError('--dynamodb-table には --since と --until（JST の YYYY-MM-DD）が必要です')
    since, until = _parse_day(args.since), _parse_day(args.until)
    if until < since or (until - since).days > MAX_DYNAMO_DAYS:
        raise ValueError(f'--since / --until の範囲が不正です（最大 {MAX_DYNAMO_DAYS} 日）')
    import boto3
    table = boto3.resource('dynamodb').Table(args.dynamodb_table)
    return list(iter_chatlog_items(table, since, until, args.shards, args.max_rows))


def _parse_args(argv):
    parser = argparse.ArgumentParser(description='ノウハウ改善ループの週次件数（読み取り専用）')
    parser.add_argument('--chatlogs')
    parser.add_argument('--dynamodb-table')
    parser.add_argument('--since')
    parser.add_argument('--until')
    parser.add_argument('--shards', type=int, default=DEFAULT_SHARDS)
    parser.add_argument('--max-rows', type=int, default=DEFAULT_MAX_ROWS)
    parser.add_argument('--ledger')
    parser.add_argument('--rewrite-logs')
    parser.add_argument('--loop-start')
    parser.add_argument('--json', action='store_true')
    return parser.parse_args(argv)


def main(argv=None):
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    if not args.chatlogs and not args.dynamodb_table:
        print('入力が必要です: --chatlogs または --dynamodb-table', file=sys.stderr)
        return 2
    if args.chatlogs and args.dynamodb_table:
        print('--chatlogs と --dynamodb-table は同時に指定できません', file=sys.stderr)
        return 2
    try:
        chat_raw = list(read_jsonl(args.chatlogs)) if args.chatlogs else _dynamo_rows(args)
        ledger_rows = list(read_jsonl(args.ledger)) if args.ledger else []
        rewrite_rows = list(read_jsonl(args.rewrite_logs)) if args.rewrite_logs else []
        loop_start = _parse_day(args.loop_start) if args.loop_start else None
    except (ValueError, OSError) as error:
        print(f'読み込みに失敗しました: {error}', file=sys.stderr)
        return 2
    salt = os.environ.get('LOOP_METRICS_SALT', '')
    report = build_report(chat_raw, ledger_rows, rewrite_rows, salt, loop_start)
    report['notes'] = notes_for(args, bool(args.ledger), bool(args.rewrite_logs), report['total'],
                                ledger_facts(ledger_rows, loop_start))
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, default=str))
    else:
        print(render_markdown(report))
        for note in report['notes']:
            print(f'- 注記: {note}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
