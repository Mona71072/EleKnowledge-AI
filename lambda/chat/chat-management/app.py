"""
EleKnowledge Chat Management Lambda Function
Session and Message Management
"""
import json
import re
import os
import boto3
import threading
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import unquote
from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
from botocore.exceptions import ClientError
from decimal import Decimal

# 日別集計用キー（metricDay / metricDayShard）。rag-function と同じ実装（同ディレクトリの chatlog_metric_keys.py）
import sys as _sys  # noqa: E402
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in _sys.path:
    _sys.path.insert(0, _HERE)
import chatlog_metric_keys  # noqa: E402

# Initialize AWS clients
dynamodb = boto3.resource('dynamodb', region_name=os.environ.get('AWS_REGION', 'ap-northeast-1'))

# Environment variables
CHATLOGS_TABLE_NAME = os.environ.get('CHATLOGS_TABLE')
ENVIRONMENT = os.environ.get('ENVIRONMENT', 'dev')
FEEDBACK_METRIC_NAMESPACE = os.environ.get('FEEDBACK_METRIC_NAMESPACE', 'EleKnowledge/Feedback')
ADMIN_GROUP_NAME = os.environ.get('ADMIN_GROUP_NAME', 'admin')

# DynamoDB table
chatlogs_table = dynamodb.Table(CHATLOGS_TABLE_NAME)
# 管理画面の一覧の並列 Query 用（低レベル client はスレッド安全。resource の Table はスレッド間で共有しない）。
# client の生成は認証情報の解決を伴うため、一覧を初めて読む時に 1 回だけ作る（_get_chatlogs_client）
chatlogs_client = None
_serializer = TypeSerializer()
_deserializer = TypeDeserializer()

# 👎 理由コード（成功＝資料到達＋疑問解決。何がダメかを採取）
# unresolved は「直す場所の入口」であり KB が悪いと決め打ちしない → failures で人手振り分け
FEEDBACK_REASONS = frozenset({
    'wrong_doc',    # 資料が違う → 検索・フィルタ・KB
    'unresolved',   # 疑問が解けない → failures で検索／snippet／作文／聞き返し等に振り分け
    'bad_answer',   # 回答がおかしい → プロンプト・弱ゲート
    'other',        # その他
})
# 旧データに残る値（新規 PUT では FEEDBACK_REASONS 外＝400。一覧表示はそのまま）
# wrong_page: 頁が違う（廃止・頁誘導仕様ではないため）
FEEDBACK_COMMENT_MAX = 200
WISH_TEXT_MAX = 1000
FAILURES_DEFAULT_LIMIT = 50
FAILURES_HARD_LIMIT = 100

# チャット履歴の保存期間（AGENTS.md の不変条件: TTL 60 日。行の ttl もこの値で付ける）
CHATLOG_TTL_SECONDS = 60 * 24 * 60 * 60
CHATLOG_RETENTION_DAYS = CHATLOG_TTL_SECONDS // (24 * 60 * 60)
# TTL の削除待ちの余裕: AWS の文書は期限切れの行を「通常は期限から数日以内に」消すとだけ書き、上限を約束しない
# （DynamoDB 開発者ガイド「Using time to live (TTL) in DynamoDB」）。「数日」に余裕を見て 7 日読む
CHATLOG_TTL_DELETE_GRACE_DAYS = 7

# 管理画面の一覧（失敗・要望）は日別 GSI を「日 × 全シャード」で Query する（issue #130。Scan は使わない）
METRIC_DAY_INDEX_NAME = 'metricDayShard-timestamp-index'
# 並列数（同じ日のシャードの中だけ。シャード数を超えては使わない）: 2026-12-03 の計測で 60 日 × 10 シャードの Query が
# 順番だと 30 秒、10 並列で 4 秒（API Gateway の 29 秒に収める）
ADMIN_LIST_QUERY_WORKERS = max(1, int(os.environ.get('ADMIN_LIST_QUERY_WORKERS', '10')))
# 読みすぎの歯止め: 旧 Scan の上限（100 行 × 25 ページ = 2,500 行）と同じ量。日の途中でも、超える前に読むのを止めて incomplete を返す
ADMIN_LIST_MAX_READ_ROWS = max(1, int(os.environ.get('ADMIN_LIST_MAX_READ_ROWS', '2500')))
# 1 回の Query で読む行数（Limit）: 旧 Scan の 1 ページと同じ 100 行。上限の残りから 1 ページずつ枠を取る
ADMIN_LIST_QUERY_PAGE_ROWS = 100

# 振り分け（triage。設計 docs/design-2026-09-10-dashboard-v2.md §9.4）
JST = timezone(timedelta(hours=9))
TRIAGE_STATUSES = frozenset({'open', 'in_progress', 'done', 'wontfix'})
TRIAGE_CAUSES = frozenset({'search', 'snippet', 'writing', 'clarify', 'kb_missing', 'scope', 'user', 'other'})
TRIAGE_NOTE_MAX = 200
TRIAGE_REF_MAX = 100
SENPAI_HISTORY_MAX_PAGES = 25
SENPAI_HISTORY_PAGE_SIZE = 500
SENPAI_HISTORY_MAX_MESSAGES = 400
SENPAI_HISTORY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
# ヒント（§9.3）: 上位スコアが「弱い」とみなす仮の閾値。トレース実装後に実測で決める
WEAK_SCORE_THRESHOLD = 0.45

# 画面で測った回答の表示時間（POST /chat/client-timing。設計 docs/design-2026-11-20-rag-streaming.md §6.5）
CLIENT_TIMING_ROUTE = '/chat/client-timing'
# 画面が送信ごとに作る ID（clientRequestId）の形。rag-function の RAG_CLIENT_REQUEST_ID_PATTERN と同じ正規表現。
# サーバーの rag_request のログ行とこの値で突き合わせる（userId は使わない）。
CLIENT_REQUEST_ID_PATTERN = re.compile(
    r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}')
CLIENT_TIMING_TRANSPORTS = frozenset({'stream'})
CLIENT_TIMING_OUTCOMES = frozenset({'done', 'interrupted', 'unconfirmed', 'stopped', 'fallback', 'error'})
CLIENT_TIMING_RESPONSE_TYPES = frozenset({'pages', 'clarify', 'not_found'})
# 起点（画面で送信の処理を始めた時点）からの経過ミリ秒。0〜10 分
CLIENT_TIMING_MS_MAX = 600000
CLIENT_TIMING_MS_FIELDS = ('httpStartMs', 'acceptedMs', 'firstAnswerTextMs', 'doneMs')
CLIENT_TIMING_SCHEMA_VERSION = 1


def _safe_error_label(error: Exception) -> str:
    """Return exception metadata without exposing its message or traceback."""
    label = f"exception_type={type(error).__name__}"
    if isinstance(error, ClientError):
        error_data = error.response.get('Error') or {}
        code = error_data.get('Code') if isinstance(error_data, dict) else None
        if code:
            label += f" error_code={code}"
    return label


def _chat_resource(path: str) -> str:
    """Map a request path to a route template without retaining path identifiers."""
    route = (path or '').rstrip('/')
    if route.endswith('/chat/sessions'):
        return '/chat/sessions'
    if '/chat/sessions/' in route and route.endswith('/messages'):
        return '/chat/sessions/{sessionId}/messages'
    if '/chat/sessions/' in route:
        return '/chat/sessions/{sessionId}'
    if '/chat/messages/' in route and route.endswith('/feedback'):
        return '/chat/messages/{messageId}/feedback'
    if '/chat/admin/messages/' in route and route.endswith('/triage'):
        return '/chat/admin/messages/{sessionId}/{messageId}/triage'
    if route.endswith('/chat/admin/failures'):
        return '/chat/admin/failures'
    if route.endswith('/chat/admin/suggestions'):
        return '/chat/admin/suggestions'
    if route.endswith('/chat/suggestions'):
        return '/chat/suggestions'
    if route.endswith(CLIENT_TIMING_ROUTE):
        return CLIENT_TIMING_ROUTE
    return 'unknown'


def _today_jst() -> date:
    return datetime.now(JST).date()


def admin_list_floor(today: date = None) -> date:
    """一覧で読む最も古い日: 保存期間（TTL 60 日）＋削除待ちの余裕。これより前は Query しない。"""
    today = today or _today_jst()
    return today - timedelta(days=CHATLOG_RETENTION_DAYS + CHATLOG_TTL_DELETE_GRACE_DAYS)


def admin_list_days(since: str = None, until: str = None, today: date = None) -> list:
    """一覧で読む JST の日付を新しい順に返す（since / until は JST の YYYY-MM-DD、両端含む）。

    指定の無い端は、下端 = admin_list_floor（保存期間＋削除待ちの余裕）、上端 = 今日。
    明示した端も、admin_list_floor より前・今日より先は読まない（大昔の日付で数千回の Query になるのを防ぐ）。
    区切ったことは呼び出し側が注記で返す。不正な日付は ValueError（→ 400）。
    日別キー metricDay は timestamp の JST の日付なので、日で区切れば timestamp の境界と一致する。
    """
    start = date.fromisoformat(since) if since else None
    end = date.fromisoformat(until) if until else None
    today = today or _today_jst()
    floor = admin_list_floor(today)
    start = max(start, floor) if start else floor
    end = min(end, today) if end else today
    days = []
    day = end
    while day >= start:
        days.append(day)
        day -= timedelta(days=1)
    return days


def _get_chatlogs_client():
    """一覧用の低レベル client を返す（無ければ作る）。スレッドを起こす前に呼ぶ。"""
    global chatlogs_client
    if chatlogs_client is None:
        chatlogs_client = boto3.client('dynamodb', region_name=os.environ.get('AWS_REGION', 'ap-northeast-1'))
    return chatlogs_client


class _ReadBudget:
    """並列の Query で共有する読み取り行数の枠（ロックつき）。

    1 回の Query の前に最大 ADMIN_LIST_QUERY_PAGE_ROWS 行の枠を取り、その数を Limit に入れる。
    Limit は DynamoDB が評価する（読む）行数の上限なので、読んだ行数の合計は全体の枠を超えない。
    使わなかった分は settle で返す。残りが 0 でも、ほかのスレッドが枠を持っている間は、返ってくるかを待つ
    （ほかの Query の戻りを待たずに「尽きた」と判定すると、枠が余っていても途中で止めてしまうため）。
    """

    def __init__(self, total: int):
        self._remaining = total
        self._outstanding = 0
        self._cond = threading.Condition()

    def take(self) -> int:
        with self._cond:
            while self._remaining <= 0 and self._outstanding > 0:
                self._cond.wait()
            grant = min(ADMIN_LIST_QUERY_PAGE_ROWS, max(0, self._remaining))
            self._remaining -= grant
            self._outstanding += grant
            return grant

    def settle(self, grant: int, used: int) -> None:
        with self._cond:
            self._outstanding -= grant
            self._remaining += max(0, grant - used)
            self._cond.notify_all()

    def exhausted(self) -> bool:
        with self._cond:
            return self._remaining <= 0 and self._outstanding == 0


def _query_day_shard(client, budget: _ReadBudget, partition_key: str, filter_expression: str,
                     names: dict, values: dict) -> tuple:
    """日別 GSI の 1 パーティション（"<日付>#<シャード>"）を、枠のある限り最後のページまで Query する。

    スレッドから呼ぶため、スレッド安全な低レベル client を使う（resource の Table は共有しない）。
    戻り値は (項目のリスト, 読んだ行数 = ScannedCount の合計, 最後まで読めたか)。
    """
    expression_values = dict(values)
    expression_values[':pk'] = partition_key
    kwargs = {
        'TableName': CHATLOGS_TABLE_NAME,
        'IndexName': METRIC_DAY_INDEX_NAME,
        'KeyConditionExpression': '#pk = :pk',
        'FilterExpression': filter_expression,
        'ExpressionAttributeNames': {**names, '#pk': 'metricDayShard'},
        'ExpressionAttributeValues': {k: _serializer.serialize(v) for k, v in expression_values.items()},
    }
    items = []
    read_rows = 0
    while True:
        grant = budget.take()
        if grant <= 0:
            return items, read_rows, False
        kwargs['Limit'] = grant
        try:
            resp = client.query(**kwargs)
        except Exception:
            budget.settle(grant, 0)   # 待っているスレッドを起こしてから例外を上へ返す
            raise
        scanned = int(resp.get('ScannedCount') or 0)
        budget.settle(grant, scanned)
        read_rows += scanned
        items.extend({k: _deserializer.deserialize(v) for k, v in raw.items()} for raw in resp.get('Items') or [])
        last_key = resp.get('LastEvaluatedKey')
        if not last_key:
            return items, read_rows, True
        kwargs['ExclusiveStartKey'] = last_key


def _query_days_newest_first(days: list, filter_expression: str, names: dict, values: dict,
                             enough=None) -> dict:
    """日別 GSI を新しい日から 1 日ずつ、その日の全シャードを並列に Query する。

    - 並列はその日のシャードの中だけ。次の日は前の日を読み終えてから始める（古い日が新しい日の枠を先に使わない）
    - enough(collected) が真になったら、読み終えた日までで止める（古い日の行は必ずそれより古い）
    - 読んだ行数は ADMIN_LIST_MAX_READ_ROWS を超えない。枠が尽きたら日の途中でも止め、incomplete=True
    戻り値: items / readCount / incomplete /
            newestDayRead（Query した最も新しい日）/ oldestDayRead（最後まで読めた最も古い日）/
            partialDay（途中で止めた日。その日の中で欠ける行は古い順とは限らない）
    """
    result = {'items': [], 'readCount': 0, 'incomplete': False,
              'newestDayRead': None, 'oldestDayRead': None, 'partialDay': None}
    if not days:
        return result
    shard_count = chatlog_metric_keys.METRIC_DAY_SHARD_COUNT
    budget = _ReadBudget(ADMIN_LIST_MAX_READ_ROWS)
    collected = result['items']
    client = _get_chatlogs_client()
    with ThreadPoolExecutor(max_workers=max(1, min(ADMIN_LIST_QUERY_WORKERS, shard_count))) as pool:
        for day in days:
            if enough is not None and enough(collected):
                break
            if budget.exhausted():
                result['incomplete'] = True
                break
            keys = [f'{day.isoformat()}#{shard}' for shard in range(shard_count)]
            if result['newestDayRead'] is None:
                result['newestDayRead'] = day.isoformat()
            finished_all = True
            for items, read, finished in pool.map(
                    lambda key: _query_day_shard(client, budget, key, filter_expression, names, values), keys):
                collected.extend(items)
                result['readCount'] += read
                finished_all = finished_all and finished
            if not finished_all:
                result['incomplete'] = True
                result['partialDay'] = day.isoformat()
                break
            result['oldestDayRead'] = day.isoformat()
    return result


def _int_or_none(value):
    return int(value) if value is not None else None


def trace_summary(item: dict):
    """retrievalTrace（docs/design-2026-09-10-retrieval-trace.md §3 第 1 版）の要約。無ければ None。

    候補配列は上限 30 件で打ち切られるため、件数は gate の集計値から出す。
    """
    tr = item.get('retrievalTrace') or {}
    if not tr or 'gate' not in tr:
        return None
    gate = tr.get('gate') or {}
    excluded = gate.get('excludedCounts') or {}
    gen = tr.get('generation') or {}
    scores = [float(s) for s in (gate.get('scores') or []) if s is not None]
    selected = int(gate.get('selectedCount') or 0)
    attempt_ms = [a.get('latencyMs') for a in (tr.get('searchAttempts') or [])
                  if a.get('latencyMs') is not None]
    return {
        # マージ後（機種スコープ除外・重複統合の後）の候補数 = 採用 + 閾値未満 + 上限超過
        'mergedCount': selected + int(excluded.get('below_threshold') or 0)
        + int(excluded.get('limit') or 0),
        'selectedCount': selected,
        'excludedByModelScope': int(excluded.get('model_scope') or 0),
        'topScore': max(scores) if scores else None,
        'inputTokens': _int_or_none(gen.get('inputTokens')),
        'outputTokens': _int_or_none(gen.get('outputTokens')),
        'latencyMs': {
            'retrieve': int(sum(attempt_ms)) if attempt_ms else None,
            'generate': _int_or_none(gen.get('latencyMs')),
            'total': _int_or_none((tr.get('latencyMs') or {}).get('total')),
        },
    }


def normalize_triage(item: dict) -> dict:
    t = item.get('triage') or {}
    return {
        'status': t.get('status') or 'open',
        'cause': t.get('cause'),
        'note': t.get('note'),
        'ref': t.get('ref'),
        'by': t.get('by'),
        'at': t.get('at'),
    }


def build_hints(item: dict, summary: dict = None, previous_was_clarify: bool = False) -> list:
    """機械的な手がかり（判断ではない。設計 §9.3）。"""
    hints = []
    reason = item.get('feedbackReason')
    rt = item.get('responseType')
    opens = int(item.get('documentOpens') or 0)
    filters = item.get('queryFilters') or {}
    cats = filters.get('category')
    cats = cats if isinstance(cats, list) else ([cats] if cats else [])
    if summary:
        excluded = summary.get('excludedByModelScope') or 0
        if excluded >= 3 and reason == 'wrong_doc':
            hints.append(f'機種スコープで {excluded} 件除外 → スコープ表を疑う')
        top = summary.get('topScore')
        if top is not None and top < WEAK_SCORE_THRESHOLD and (rt == 'not_found' or reason == 'wrong_doc'):
            hints.append(f'上位スコアが弱い（{top:.2f}）→ 検索語・略語展開')
        merged = summary.get('mergedCount') or 0
        if len(cats) >= 2 and merged < 5:
            hints.append(f'カテゴリ過絞り（候補 {merged} 件）')
    if opens > 0 and reason in ('unresolved', 'bad_answer'):
        hints.append(f'資料は開かれた（{opens} 件）→ 検索は当たり、snippet か作文')
    elif opens > 0:
        hints.append(f'資料は開かれた（{opens} 件）')
    if item.get('reformulatedAt') and item.get('feedback') != 'good' and opens == 0:
        hints.append('言い換え後に評価なし → 暗黙の失敗')
    if previous_was_clarify:
        hints.append('聞き返し後の結合検索を確認')
    return hints


def emit_feedback_metric(feedback: str) -> None:
    """Emit an Embedded Metric Format (EMF) log so CloudWatch counts feedback in
    real time. Both FeedbackGood and FeedbackBad are always emitted (one 1, one 0)
    so the like-rate metric-math (Good / (Good + Bad)) always has data points and
    no table scan is needed for live dashboards.
    """
    try:
        emf = {
            '_aws': {
                'Timestamp': int(time.time() * 1000),
                'CloudWatchMetrics': [{
                    'Namespace': FEEDBACK_METRIC_NAMESPACE,
                    'Dimensions': [['Environment']],
                    'Metrics': [{'Name': 'FeedbackGood'}, {'Name': 'FeedbackBad'}],
                }],
            },
            'Environment': ENVIRONMENT,
            'FeedbackGood': 1 if feedback == 'good' else 0,
            'FeedbackBad': 1 if feedback == 'bad' else 0,
        }
        print(json.dumps(emf))
    except Exception as e:  # noqa: BLE001 - metrics must never break the request
        print(f"[chat] method=internal resource=feedback_metric {_safe_error_label(e)}")


def get_caller_id(event) -> str:
    """検証済み Cognito クレームから呼び出し元の sub を返す。

    API Gateway の Cognito Authorizer が保証するのは「誰かがログイン済みである」
    ことだけで、「どのユーザーか」はここで確定させる必要がある。
    クエリ文字列やボディの userId はクライアントが自由に詐称できるため使わない。
    """
    claims = (event.get('requestContext', {}) or {}).get('authorizer', {}).get('claims', {}) or {}
    return claims.get('sub') or ''


def is_admin(event) -> bool:
    """Cognito グループに admin が含まれるか（サーバー側必須。UI ガードだけでは不十分）。"""
    claims = (event.get('requestContext', {}) or {}).get('authorizer', {}).get('claims', {}) or {}
    groups = claims.get('cognito:groups', '')
    if isinstance(groups, list):
        group_list = [str(g).strip() for g in groups if str(g).strip()]
    else:
        group_list = [g.strip() for g in str(groups).split(',') if g.strip()]
    return ADMIN_GROUP_NAME in group_list


def owns_session(session_id: str, user_id: str) -> bool:
    """session_id が user_id のものであるかを判定する。

    chatlogs テーブルは PK=sessionId / SK=messageId で、各アイテムが userId を
    持つ。同一セッション内の userId は同じなので先頭 1 件で判定できる。
    存在しないセッションは False（呼び出し側で 404 に丸める）。
    """
    if not session_id or not user_id:
        return False
    try:
        response = chatlogs_table.query(
            KeyConditionExpression='sessionId = :sid',
            ExpressionAttributeValues={':sid': session_id},
            Limit=1
        )
    except ClientError as e:
        return False
    items = response.get('Items', [])
    return bool(items) and items[0].get('userId') == user_id


def get_session_owner_and_mode(session_id: str, user_id: str) -> tuple:
    """owns_session と同じ判定を 1 回の Query で行い、セッションの ragMode も返す。

    戻り値は (所有者か, モード)。所有者でない・存在しない場合は (False, None)。
    モードは先頭の user/assistant メッセージの ragMode（旧データは normal）。
    取れなければ None。rag-function の get_session_rag_mode と同じ読み方。
    """
    if not session_id or not user_id:
        return False, None
    try:
        response = chatlogs_table.query(
            KeyConditionExpression='sessionId = :sid',
            ExpressionAttributeValues={':sid': session_id},
            Limit=10,
        )
    except ClientError:
        return False, None
    items = response.get('Items', [])
    if not items or items[0].get('userId') != user_id:
        return False, None
    for item in items:
        if item.get('role') in ('user', 'assistant'):
            return True, item.get('ragMode') or 'normal'
    return True, None


# Custom JSON encoder for Decimal
class DecimalEncoder(json.JSONEncoder):
    def default(self, obj):
        if isinstance(obj, Decimal):
            return float(obj)
        return super(DecimalEncoder, self).default(obj)


def calculate_days_until_deletion(ttl: int) -> int:
    """Calculate days remaining until TTL deletion"""
    current_time = int(time.time())
    seconds_remaining = ttl - current_time
    days_remaining = max(0, seconds_remaining // (24 * 60 * 60))
    return days_remaining


SESSION_TITLE_MAX_LENGTH = 50


def build_session_title(content) -> str:
    """セッション一覧のタイトルをメッセージ本文から作る。

    機種未指定時に RAG が回答の先頭へ付ける注意書き（「※機種未指定のため…」）や
    Markdown の見出し記号をそのままタイトルにすると、どのセッションも同じ文字列になり
    履歴を判別できなくなるため取り除く。
    """
    text = (content or '').strip()

    # 先頭の注意書き段落（※ で始まる）は定型文なので落とす
    while text.startswith('※'):
        _, sep, rest = text.partition('\n\n')
        if not sep:
            _, sep, rest = text.partition('\n')
        if not sep:
            return 'Untitled'
        text = rest.strip()

    # Markdown の見出し・引用記号を落として素の文にする
    text = text.lstrip('#>*- \t')
    text = text.replace('**', '').strip()
    if not text:
        return 'Untitled'
    return text[:SESSION_TITLE_MAX_LENGTH]


def get_sessions_by_user(user_id: str, limit: int = 50, mode: str = None) -> list:
    """Get all sessions for a user"""
    try:
        messages = []
        matching_session_ids = set()
        exclusive_start_key = None
        while True:
            query = {
                'IndexName': 'userId-timestamp-index',
                'KeyConditionExpression': 'userId = :uid',
                # Hide logically-deleted messages (deleted flag null/false only)
                'FilterExpression': 'attribute_not_exists(#del) OR #del = :false',
                # 一覧に使う属性だけを返す（回答の検索トレース・出典などを Lambda へ運ばない）。
                # 読み取り容量は項目サイズで決まるため、この指定では減らない。
                'ProjectionExpression': '#sid, #rm, #ts, #ttl, #title, #role, #content, '
                                       '#senpaiConversationId, #senpaiTurnId',
                'ExpressionAttributeNames': {
                    '#del': 'deleted', '#sid': 'sessionId', '#rm': 'ragMode',
                    '#ts': 'timestamp', '#ttl': 'ttl', '#title': 'sessionTitle',
                    '#role': 'role', '#content': 'content',
                    '#senpaiConversationId': 'senpaiConversationId',
                    '#senpaiTurnId': 'senpaiTurnId',
                },
                'ExpressionAttributeValues': {':uid': user_id, ':false': False},
                'ScanIndexForward': False,
                'Limit': limit * 10,
            }
            if exclusive_start_key:
                query['ExclusiveStartKey'] = exclusive_start_key
            response = chatlogs_table.query(**query)
            page = response.get('Items', [])
            messages.extend(page)
            for message in page:
                session_id = message.get('sessionId')
                message_mode = message.get('ragMode') or 'normal'
                if (
                    session_id
                    and not str(session_id).startswith('wish-')
                    and 'senpaiConversationId' not in message
                    and 'senpaiTurnId' not in message
                    and (mode is None or message_mode == mode)
                ):
                    matching_session_ids.add(session_id)
            exclusive_start_key = response.get('LastEvaluatedKey')
            if not exclusive_start_key or len(matching_session_ids) >= limit:
                break
        
        # Group by sessionId and get session metadata
        sessions_dict = {}
        # タイトル採用済みメッセージの優先度（小さいほど優先）
        title_rank = {}
        for msg in messages:
            session_id = msg['sessionId']
            message_mode = msg.get('ragMode') or 'normal'
            if mode and message_mode != mode:
                continue
            # 改善要望（product_wish）はチャット履歴一覧に出さない
            if str(session_id).startswith('wish-'):
                continue
            # 先輩相談は相談IDでグループ化する専用一覧だけに表示する。
            if 'senpaiConversationId' in msg or 'senpaiTurnId' in msg:
                continue
            timestamp = msg['timestamp']
            session = sessions_dict.get(session_id)
            if session is None:
                session = {
                    'sessionId': session_id,
                    'createdAt': timestamp,
                    'lastMessageTime': timestamp,
                    'messageCount': 0,
                    'title': 'Untitled',
                    'ttl': msg.get('ttl', 0),
                    'ragMode': message_mode,
                }
                sessions_dict[session_id] = session
                title_rank[session_id] = None

            session['messageCount'] += 1
            if timestamp > session['lastMessageTime']:
                session['lastMessageTime'] = timestamp
            if timestamp < session['createdAt']:
                session['createdAt'] = timestamp
            # 残り日数は最後のメッセージが消えるまで（= 最大 TTL）で示す
            if msg.get('ttl', 0) > session['ttl']:
                session['ttl'] = msg.get('ttl', 0)

            # タイトルは RAG が最初のやりとりで生成した sessionTitle を最優先で使う。
            # 無い場合（生成前の既存セッション・生成失敗時）はそのセッションの
            # 「最初のユーザー質問」を使う。直近メッセージ（多くは AI 回答）を使うと、
            # 機種未指定の注意書きで一覧が埋まる。
            stored_title = str(msg.get('sessionTitle') or '').strip()
            # rank: 0=生成済み見出し / 1=ユーザー発言 / 2=それ以外、同順位なら古い方
            if stored_title:
                rank = (0, timestamp)
            else:
                rank = (1 if msg.get('role') == 'user' else 2, timestamp)
            if title_rank[session_id] is None or rank < title_rank[session_id]:
                title_rank[session_id] = rank
                session['title'] = (
                    stored_title[:SESSION_TITLE_MAX_LENGTH]
                    if stored_title
                    else build_session_title(msg.get('content'))
                )
        
        # Convert to list and calculate days until deletion
        sessions = list(sessions_dict.values())
        for session in sessions:
            session['daysUntilDeletion'] = calculate_days_until_deletion(session['ttl'])
        
        # Sort by last message time (newest first)
        sessions.sort(key=lambda x: x['lastMessageTime'], reverse=True)
        
        return sessions[:limit]
        
    except ClientError as e:
        raise


def _valid_senpai_conversation_id(value: str) -> bool:
    """Return whether a path conversation ID is a canonical UUID."""
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value.lower()
    except (ValueError, AttributeError):
        return False


def _query_user_history(user_id: str) -> tuple[list, bool]:
    """Read a bounded user's ChatLogs history through the existing user GSI."""
    items = []
    exclusive_start_key = None
    complete = True
    for _page_number in range(SENPAI_HISTORY_MAX_PAGES):
        query = {
            'IndexName': 'userId-timestamp-index',
            'KeyConditionExpression': 'userId = :uid',
            'ExpressionAttributeValues': {':uid': user_id},
            'ScanIndexForward': False,
            'Limit': SENPAI_HISTORY_PAGE_SIZE,
        }
        if exclusive_start_key:
            query['ExclusiveStartKey'] = exclusive_start_key
        response = chatlogs_table.query(**query)
        items.extend(response.get('Items') or [])
        exclusive_start_key = response.get('LastEvaluatedKey')
        if not exclusive_start_key:
            break
    else:
        complete = False
    return items, complete


def _visible_senpai_item(item: dict, now: int) -> bool:
    """Keep only live, visible, explicitly tagged Senpai conversation rows."""
    if item.get('deleted') is True or item.get('role') == 'product_wish':
        return False
    ttl = item.get('ttl')
    if ttl is not None:
        try:
            if int(ttl) <= now:
                return False
        except (TypeError, ValueError):
            return False
    return (
        _valid_senpai_conversation_id(item.get('senpaiConversationId'))
        and _valid_senpai_conversation_id(item.get('senpaiTurnId'))
    )


# Senpai UI model filter keys (mirrors UI_MODEL_FILTERS in the RAG Lambda).
# SYNC: tests/unit/test_senpai_history.py::test_senpai_model_types_match_rag_ui_model_filters
SENPAI_MODEL_TYPES = frozenset({
    'AXIEZ', 'AXIEZ-LINKs', 'NEXCUBE', 'メルシティ', 'メルワイド', 'エスカレーター',
})


# Lanes whose assistant rows keep the model filter in queryFilters: the normal lane and the
# research job (ragMode=senpai_research). The law lane never has a model filter.
SENPAI_MODEL_FILTER_MODES = frozenset({'normal', 'senpai_research'})


def _saved_senpai_model_type(row: dict):
    """Return the saved model filter only when it is a known UI key on a lane that has one."""
    if row.get('role') != 'assistant' or (row.get('ragMode') or 'normal') not in SENPAI_MODEL_FILTER_MODES:
        return None
    filters = row.get('queryFilters')
    value = filters.get('modelType') if isinstance(filters, dict) else None
    if isinstance(value, str) and value in SENPAI_MODEL_TYPES:
        return value
    return None


def get_senpai_sessions_by_user(user_id: str) -> tuple[list, bool]:
    """Group a bounded set of the caller's live tagged messages by conversation."""
    items, complete = _query_user_history(user_id)
    now = int(time.time())
    grouped = {}
    for item in items:
        if item.get('userId') != user_id or not _visible_senpai_item(item, now):
            continue
        conversation_id = item['senpaiConversationId']
        group = grouped.setdefault(conversation_id, {
            'conversationId': conversation_id,
            'title': None,
            'createdAt': item.get('timestamp'),
            'lastMessageTime': item.get('timestamp'),
            'messageCount': 0,
            '_turnIds': set(),
            '_firstQuestionAt': None,
            '_ttl': 0,
        })
        timestamp = item.get('timestamp') or ''
        if not group['createdAt'] or timestamp < group['createdAt']:
            group['createdAt'] = timestamp
        if timestamp > (group['lastMessageTime'] or ''):
            group['lastMessageTime'] = timestamp
        if item.get('role') == 'user':
            turn_id = item.get('senpaiTurnId')
            if turn_id not in group['_turnIds']:
                group['_turnIds'].add(turn_id)
                group['messageCount'] += 1
            if group['_firstQuestionAt'] is None or timestamp < group['_firstQuestionAt']:
                group['_firstQuestionAt'] = timestamp
                group['title'] = item.get('content') or 'Untitled'
        try:
            group['_ttl'] = max(group['_ttl'], int(item.get('ttl') or 0))
        except (TypeError, ValueError):
            pass
    sessions = []
    for session in grouped.values():
        if not session['messageCount']:
            complete = False
            continue
        sessions.append(session)
    sessions.sort(key=lambda row: row['lastMessageTime'] or '', reverse=True)
    if len(sessions) > 50:
        complete = False
    sessions = sessions[:50]
    for session in sessions:
        ttl = session.pop('_ttl')
        session.pop('_firstQuestionAt')
        session.pop('_turnIds')
        session['title'] = build_session_title(session['title'])
        session['daysUntilDeletion'] = calculate_days_until_deletion(ttl)
    return sessions, complete


# The "工技先輩のまとめ" row is saved by the synthesis Lambda; it has no user row of its own.
SENPAI_SYNTHESIS_MODE = 'senpai_synthesis'


def _attach_synthesis_rows(grouped: dict, synthesis_rows: list) -> bool:
    """Ride each synthesis row along with a lane group of its own turn.

    Returns False when a row has no sibling lane group (its turn was trimmed or
    never saved), so the caller can mark the history as incomplete.
    """
    attached_all = True
    for row in synthesis_rows:
        turn_id = row['senpaiTurnId']
        host = next(
            (grouped[key] for key in (('normal', turn_id), ('law', turn_id)) if key in grouped),
            None,
        )
        if host is None:
            attached_all = False
            continue
        host.append(row)
    return attached_all


def get_senpai_messages_by_user(user_id: str, conversation_id: str) -> tuple[list, bool]:
    """Return newest whole turns within bounded row and serialized-body limits."""
    items, complete = _query_user_history(user_id)
    now = int(time.time())
    grouped = {}
    synthesis_rows = []
    for item in items:
        if item.get('userId') != user_id or item.get('senpaiConversationId') != conversation_id:
            continue
        if not _visible_senpai_item(item, now):
            complete = False
            continue
        if item.get('role') not in ('user', 'assistant'):
            complete = False
            continue
        if item.get('ragMode') == SENPAI_SYNTHESIS_MODE:
            synthesis_rows.append(item)
            continue
        group_key = (item.get('ragMode') or 'normal', item['senpaiTurnId'])
        grouped.setdefault(group_key, []).append(item)

    complete = _attach_synthesis_rows(grouped, synthesis_rows) and complete

    turn_groups = []
    for key, rows in grouped.items():
        user_rows = [row for row in rows if row.get('role') == 'user']
        if not user_rows:
            # TTL or incomplete writes can leave an assistant without its question.
            complete = False
            continue
        rows = sorted(rows, key=lambda row: (row.get('timestamp') or '', row.get('messageId') or ''))
        for row in rows:
            if 'ttl' in row:
                row['daysUntilDeletion'] = calculate_days_until_deletion(row['ttl'])
            model_type = _saved_senpai_model_type(row)
            if model_type:
                row['modelType'] = model_type
            # SECURITY: 検索トレース（検索語・候補本文）は利用者向け応答に含めない（設計 §5）。
            # modelType の取り出しで使うため、その後で外す。
            row.pop('retrievalTrace', None)
        newest_time = max((row.get('timestamp') or '') for row in rows)
        turn_groups.append((newest_time, key, rows))

    turn_groups.sort(key=lambda group: (group[0], group[1]), reverse=True)
    envelope = {
        'context': 'senpai',
        'conversationId': conversation_id,
        'complete': False,
        'readOnly': False,
        'messages': [],
    }
    base_bytes = len(json.dumps(envelope, cls=DecimalEncoder, ensure_ascii=False).encode('utf-8')) - 2
    selected = []
    selected_message_bytes = 0
    for _newest_time, _key, rows in turn_groups:
        if len(selected) + len(rows) > SENPAI_HISTORY_MAX_MESSAGES:
            complete = False
            break
        row_sizes = [
            len(json.dumps(row, cls=DecimalEncoder, ensure_ascii=False).encode('utf-8'))
            for row in rows
        ]
        candidate_count = len(selected) + len(rows)
        candidate_bytes = (
            base_bytes + selected_message_bytes + sum(row_sizes)
            + max(0, candidate_count - 1) * 2
        )
        if candidate_bytes > SENPAI_HISTORY_MAX_RESPONSE_BYTES:
            complete = False
            break
        selected.extend(rows)
        selected_message_bytes += sum(row_sizes)

    selected.sort(key=lambda row: (row.get('timestamp') or '', row.get('messageId') or ''))
    return selected, complete


def get_session_messages(session_id: str, limit: int = 100, fetch_all: bool = False) -> list:
    """Get messages in a session (excludes logically deleted).

    DynamoDB Limit applies before FilterExpression, so we page until we have
    enough visible rows (or the query is exhausted when fetch_all=True).
    """
    try:
        collected = []
        exclusive_start = None
        target = None if fetch_all else max(1, int(limit))

        while True:
            page_limit = 100
            if target is not None:
                page_limit = min(100, max(20, (target - len(collected)) * 2))
            kwargs = {
                'KeyConditionExpression': 'sessionId = :sid',
                'FilterExpression': (
                    '(attribute_not_exists(#del) OR #del = :false) '
                    'AND (attribute_not_exists(#role) OR #role <> :wish)'
                ),
                'ExpressionAttributeNames': {'#del': 'deleted', '#role': 'role'},
                'ExpressionAttributeValues': {
                    ':sid': session_id,
                    ':false': False,
                    ':wish': 'product_wish',
                },
                'ScanIndexForward': True if fetch_all else False,
                'Limit': page_limit,
            }
            if exclusive_start:
                kwargs['ExclusiveStartKey'] = exclusive_start

            response = chatlogs_table.query(**kwargs)
            collected.extend(response.get('Items') or [])
            exclusive_start = response.get('LastEvaluatedKey')

            if not exclusive_start:
                break
            if target is not None and len(collected) >= target:
                break

        messages = collected if fetch_all else list(reversed(collected[:target]))

        for msg in messages:
            # SECURITY: 検索トレース（検索語・候補本文）は利用者向け応答に含めない（設計 §5）
            msg.pop('retrievalTrace', None)
            if 'ttl' in msg:
                msg['daysUntilDeletion'] = calculate_days_until_deletion(msg['ttl'])

        return messages

    except ClientError as e:
        raise



def delete_session(session_id: str) -> int:
    """Logically delete all messages in a session (soft delete).

    Sets a `deleted` flag instead of removing the item, so the conversation is
    hidden from the user (and cannot be restored via the UI) while the data is
    retained for internal analysis. Physical removal is handled by TTL, and the
    DynamoDB stream archives every change (including this flag) to S3.
    """
    try:
        # Only the currently-visible (not-yet-deleted) messages
        messages = get_session_messages(session_id, fetch_all=True)

        now_iso = datetime.utcnow().isoformat() + 'Z'
        deleted_count = 0
        for msg in messages:
            chatlogs_table.update_item(
                Key={
                    'sessionId': session_id,
                    'messageId': msg['messageId']
                },
                UpdateExpression='SET #del = :true, deletedAt = :ts',
                ExpressionAttributeNames={'#del': 'deleted'},
                ExpressionAttributeValues={':true': True, ':ts': now_iso}
            )
            deleted_count += 1

        return deleted_count

    except ClientError as e:
        raise


def update_message_feedback(
    session_id: str,
    message_id: str,
    feedback: str,
    reason: str = None,
    comment: str = None,
) -> bool:
    """Update message feedback (thumbs up/down).

    bad のとき任意で reason / comment を付ける（ワンタップ分類用）。
    good のときは理由フィールドを消して残滓を残さない。
    存在しない / assistant 以外の messageId は ConditionalCheckFailed → False。
    """
    try:
        names = {'#role': 'role'}
        values = {
            ':feedback': feedback,
            ':assistant': 'assistant',
        }
        parts = ['feedback = :feedback', 'feedbackAt = :at']
        values[':at'] = datetime.utcnow().isoformat() + 'Z'
        condition = (
            'attribute_exists(sessionId) AND attribute_exists(messageId) '
            'AND #role = :assistant'
        )

        if feedback == 'bad':
            if reason:
                parts.append('feedbackReason = :reason')
                values[':reason'] = reason
            if comment:
                parts.append('feedbackComment = :comment')
                values[':comment'] = comment[:FEEDBACK_COMMENT_MAX]
            kwargs = {
                'Key': {'sessionId': session_id, 'messageId': message_id},
                'UpdateExpression': 'SET ' + ', '.join(parts),
                'ConditionExpression': condition,
                'ExpressionAttributeValues': values,
                'ExpressionAttributeNames': names,
            }
        else:
            names['#fr'] = 'feedbackReason'
            names['#fc'] = 'feedbackComment'
            expr = 'SET ' + ', '.join(parts) + ' REMOVE #fr, #fc'
            kwargs = {
                'Key': {'sessionId': session_id, 'messageId': message_id},
                'UpdateExpression': expr,
                'ConditionExpression': condition,
                'ExpressionAttributeValues': values,
                'ExpressionAttributeNames': names,
            }

        chatlogs_table.update_item(**kwargs)
        return True

    except ClientError as e:
        if e.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return False
        raise


def _failure_session_messages(session_id: str, cache: dict) -> list:
    """失敗一覧で使う、削除されていない同一会話の履歴を取得する。"""
    if session_id not in cache:
        try:
            msgs = get_session_messages(session_id, fetch_all=True)
        except ClientError:
            msgs = []
        cache[session_id] = msgs
    return cache[session_id]


def _session_user_query_before(session_id: str, assistant_ts: str, cache: dict) -> str:
    """元の質問 ID を持たない旧データに、従来の時刻照合を使う。"""
    prev = ''
    for msg in _failure_session_messages(session_id, cache):
        ts = msg.get('timestamp') or ''
        if ts >= assistant_ts:
            break
        if msg.get('role') == 'user':
            prev = (msg.get('content') or '').strip()
    return prev


def _failure_user_query(item: dict, cache: dict) -> str:
    """明示された質問が見つからない場合は、別の質問で穴埋めしない。"""
    session_id = item.get('sessionId') or ''
    if 'clarificationQuestionMessageId' not in item:
        return _session_user_query_before(session_id, item.get('timestamp') or '', cache)
    question_id = item['clarificationQuestionMessageId']
    user_id = item.get('userId')
    if not session_id or not user_id or not isinstance(question_id, str) or not question_id:
        return ''
    for msg in _failure_session_messages(session_id, cache):
        if (
            msg.get('messageId') == question_id
            and msg.get('sessionId') == session_id
            and msg.get('userId') == user_id
            and msg.get('role') == 'user'
            and not msg.get('deleted')
        ):
            ttl = msg.get('ttl')
            if ttl is not None and (not isinstance(ttl, (int, Decimal)) or ttl <= time.time()):
                return ''
            content = msg.get('content')
            return content.strip() if isinstance(content, str) else ''
    return ''


def _previous_assistant_was_clarify(session_id: str, assistant_ts: str, cache: dict) -> bool:
    """この回答の直前の回答が聞き返し（clarify）だったか（セッションのキャッシュから）。"""
    if not session_id or session_id not in cache:
        return False
    prev = None
    for msg in cache[session_id]:
        ts = msg.get('timestamp') or ''
        if ts >= assistant_ts:
            break
        if msg.get('role') == 'assistant':
            prev = msg
    return bool(prev and prev.get('responseType') == 'clarify')


def list_failure_messages(kind: str = 'all', limit: int = FAILURES_DEFAULT_LIMIT,
                          since: str = None, until: str = None, triage: str = 'all') -> dict:
    """admin 用: bad フィードバック・not_found（・言い換え）を新しい順に返す。

    日別 GSI（metricDayShard-timestamp-index）を期間の日ごとに全シャード Query + Filter（Scan は使わない）。
    since / until は JST の日付（YYYY-MM-DD、両端含む）。無い端は保存期間（TTL 60 日）で区切る。
    triage は open / in_progress / done / wontfix / all。
    """
    limit = max(1, min(int(limit or FAILURES_DEFAULT_LIMIT), FAILURES_HARD_LIMIT))
    kind = (kind or 'all').lower()
    if kind not in ('all', 'bad', 'not_found', 'reformulated'):
        kind = 'all'
    triage = (triage or 'all').lower()
    if triage not in TRIAGE_STATUSES and triage != 'all':
        triage = 'all'

    # role=assistant かつ (feedback=bad OR responseType=not_found)、未削除
    filter_parts = [
        '#role = :assistant',
        '(attribute_not_exists(#del) OR #del = :false)',
    ]
    values = {
        ':assistant': 'assistant',
        ':false': False,
    }
    names = {'#role': 'role', '#del': 'deleted', '#rt': 'responseType'}

    if kind == 'bad':
        filter_parts.append('feedback = :bad')
        values[':bad'] = 'bad'
    elif kind == 'not_found':
        filter_parts.append('#rt = :not_found')
        values[':not_found'] = 'not_found'
    elif kind == 'reformulated':
        # 言い換え: 回答直後に次の質問が来て、👍 が無い（資料クリックの有無は項目側で判定）
        filter_parts.append('attribute_exists(reformulatedAt) AND (attribute_not_exists(feedback) OR feedback <> :good) AND (attribute_not_exists(documentOpens) OR documentOpens = :zero)')
        values[':good'] = 'good'
        values[':zero'] = 0
    else:
        filter_parts.append('(feedback = :bad OR #rt = :not_found)')
        values[':bad'] = 'bad'
        values[':not_found'] = 'not_found'

    # 期間は読む日（パーティション）で区切る。不正な日付は ValueError → 呼び出し側で 400
    # 「今日（JST）」は 1 つの要求で 1 回だけ求める（午前 0 時をまたいでも、読む日と注記の下端をそろえる）
    today = _today_jst()
    days = admin_list_days(since, until, today=today)
    # 明示した期間が読む範囲の下端より古ければ、注記で実際に読んだ期間を返す（黙って空にしない）
    floor = admin_list_floor(today)
    requested_start = date.fromisoformat(since) if since else None
    requested_end = date.fromisoformat(until) if until else None
    clipped = ((requested_start is not None and requested_start < floor)
               or (requested_end is not None and requested_end < floor))
    clipped_from = floor.isoformat() if clipped else None

    if triage == 'open':
        names['#tr'] = 'triage'
        names['#st'] = 'status'
        filter_parts.append('(attribute_not_exists(#tr) OR #tr.#st = :open)')
        values[':open'] = 'open'
    elif triage != 'all':
        names['#tr'] = 'triage'
        names['#st'] = 'status'
        filter_parts.append('#tr.#st = :tst')
        values[':tst'] = triage

    filter_expression = ' AND '.join(filter_parts)
    # 式で使っていない別名を渡すと DynamoDB が ValidationException を返す（kind=bad / reformulated で 500 になった）
    used_names = set(re.findall(r'#\w+', filter_expression))
    names = {key: value for key, value in names.items() if key in used_names}

    result = _query_days_newest_first(days, filter_expression, names, values)
    collected = result['items']
    scanned_count = result['readCount']
    incomplete = result['incomplete']
    collected.sort(key=lambda x: x.get('timestamp') or '', reverse=True)
    matched_count = len(collected)
    truncated = matched_count > limit
    collected = collected[:limit]

    session_cache = {}
    failures = []
    for item in collected:
        ts = item.get('timestamp') or ''
        session_id = item.get('sessionId') or ''
        user_query = _failure_user_query(item, session_cache)
        candidates = item.get('pageCandidates') or []
        top_docs = []
        for c in candidates[:5]:
            name = c.get('documentName') or c.get('name') or ''
            if name:
                top_docs.append(name)
        if not top_docs:
            for d in (item.get('sourceDocuments') or [])[:5]:
                name = d.get('documentName') or ''
                if name:
                    top_docs.append(name)

        opens = int(item.get('documentOpens') or 0)
        reformulated = bool(item.get('reformulatedAt')) and item.get('feedback') != 'good' and opens == 0
        signal = []
        if item.get('feedback') == 'bad':
            signal.append('bad')
        if item.get('responseType') == 'not_found':
            signal.append('not_found')
        if reformulated:
            signal.append('reformulated')
        summary = trace_summary(item)

        failures.append({
            'sessionId': session_id,
            'messageId': item.get('messageId'),
            'timestamp': ts,
            'signals': signal,
            'ragMode': item.get('ragMode') or 'normal',
            'responseType': item.get('responseType'),
            'feedback': item.get('feedback'),
            'feedbackReason': item.get('feedbackReason'),
            'feedbackComment': item.get('feedbackComment'),
            'userQuery': user_query,
            'queryFilters': item.get('queryFilters') or {},
            'topDocuments': top_docs,
            'assistantPreview': ((item.get('content') or '')[:120]),
            'opened': opens,
            'reformulated': reformulated,
            'triage': normalize_triage(item),
            'traceSummary': summary,
            'hints': build_hints(item, summary, _previous_assistant_was_clarify(session_id, ts, session_cache)),
        })

    return {
        'failures': failures,
        'count': len(failures),
        'matchedCount': matched_count,
        'truncated': truncated,
        'scannedCount': scanned_count,
        'incomplete': incomplete,
        'kind': kind,
        'since': since,
        'until': until,
        'triage': triage,
        'note': _admin_list_note(result, clipped_from),
    }


def _admin_list_note(result: dict, clipped_from: str = None) -> str:
    """一覧の注記。

    - 明示した期間が読む範囲の下端 clipped_from（保存期間＋削除待ちの余裕）より古い時は、実際に読んだ期間を出す
    - 日の境目で止めた時: 新しい日から読むので、欠けるのは古い日の分
    - 日の途中で止めた時: その日の一部とそれより前の日が欠ける（その日の中で欠ける行は古い順とは限らない）
    """
    note = 'hot window (TTL〜60日)。日別 GSI を新しい日から日ごとに Query。'
    if clipped_from:
        note += (f' 指定の期間のうち {clipped_from} より前は、読む範囲（保存期間 {CHATLOG_RETENTION_DAYS} 日＋'
                 f'削除待ちの余裕 {CHATLOG_TTL_DELETE_GRACE_DAYS} 日）の外のため読んでいません。')
        # 読んだ期間は Query の実績から組み立てる（上限で止めた時に、読んでいない日を含めない）
        newest = result.get('newestDayRead')
        if newest:
            if result.get('partialDay'):
                note += f' 読んだ期間: {result["partialDay"]}（途中まで）〜{newest}。'
            elif result.get('oldestDayRead'):
                note += f' 読んだ期間: {result["oldestDayRead"]}〜{newest}。'
    if result['incomplete']:
        # 枠をちょうど使い切った時は、最後のページに続きのキーが付くと、残りが無くても確かめられない
        note += (f' 読み取り行数の上限（{ADMIN_LIST_MAX_READ_ROWS} 行）に達したため、読み残しがあるかもしれません'
                 f'（最後まで読めたことを確かめられていません）。')
        if result.get('partialDay'):
            note += (f'{result["partialDay"]} は途中で読むのを止め（その日に読み残しがあれば、欠ける行は古い順とは限りません）、'
                     f'それより前の日は読んでいません。')
        elif result.get('oldestDayRead'):
            note += f'{result["oldestDayRead"]} より前の日は読んでいません（欠けるのは古い日の分です）。'
    return note


def save_product_wish(user_id: str, text: str, context_session_id: str = None,
                      context_rag_mode: str = None) -> dict:
    """利用者の「こうなってほしい」自由記述を chatlogs に保存（role=product_wish）。

    context_rag_mode は関連セッションのモード（normal / law）。不明なら記録しない。
    """
    text = (text or '').strip()
    if not text:
        raise ValueError('text is required')
    if len(text) > WISH_TEXT_MAX:
        raise ValueError(f'text must be at most {WISH_TEXT_MAX} characters')

    now_utc = datetime.now(timezone.utc)
    now = now_utc.isoformat().replace('+00:00', 'Z')
    ttl = int(time.time()) + CHATLOG_TTL_SECONDS
    message_id = f'wish-{int(time.time() * 1000)}-{os.urandom(4).hex()}'
    session_id = f'wish-{user_id}'

    item = {
        'sessionId': session_id,
        'messageId': message_id,
        'userId': user_id,
        'role': 'product_wish',
        'content': text,
        'timestamp': now,
        'ttl': ttl,
    }
    # 日別集計用（GSI metricDayShard-timestamp-index）。timestamp と同じ時刻から導く
    item.update(chatlog_metric_keys.metric_day_keys(now_utc, message_id))
    if context_session_id:
        item['contextSessionId'] = context_session_id
        if context_rag_mode in ('normal', 'law'):
            item['contextRagMode'] = context_rag_mode

    chatlogs_table.put_item(
        Item=item,
        ConditionExpression='attribute_not_exists(messageId)',
    )
    return {'messageId': message_id, 'timestamp': now}


def list_product_wishes(limit: int = FAILURES_DEFAULT_LIMIT) -> dict:
    """admin 用: product_wish を新しい順に返す。

    日別 GSI を今日から遡って日ごとに全シャード Query + Filter し、limit 件に届くか保存期間の端で止める。
    読み終えた日より古い日の行は必ず古いので、届いた時点の上位 limit 件は全期間の上位 limit 件と同じ。
    """
    limit = max(1, min(int(limit or FAILURES_DEFAULT_LIMIT), FAILURES_HARD_LIMIT))
    filter_expr = '#role = :wish AND (attribute_not_exists(#del) OR #del = :false)'
    names = {'#role': 'role', '#del': 'deleted'}
    values = {':wish': 'product_wish', ':false': False}

    result = _query_days_newest_first(
        admin_list_days(), filter_expr, names, values,
        enough=lambda items: len(items) >= limit,
    )
    collected = result['items']
    scanned_count = result['readCount']
    incomplete = result['incomplete']
    collected.sort(key=lambda x: x.get('timestamp') or '', reverse=True)
    collected = collected[:limit]

    wishes = []
    for item in collected:
        wishes.append({
            'sessionId': item.get('sessionId'),
            'messageId': item.get('messageId'),
            'userId': item.get('userId'),
            'text': item.get('content') or '',
            'timestamp': item.get('timestamp'),
            'contextSessionId': item.get('contextSessionId'),
            # 旧データ（contextRagMode 未記録）は normal 扱い
            'ragMode': 'law' if item.get('contextRagMode') == 'law' else 'normal',
            'triage': normalize_triage(item),
        })

    return {
        'wishes': wishes,
        'count': len(wishes),
        'scannedCount': scanned_count,
        'incomplete': incomplete,
        'note': _admin_list_note(result),
    }


def update_triage(session_id: str, message_id: str, body: dict, actor: str):
    """admin 用: 失敗・要望の振り分け（status / cause / note / ref）を行に保存する。

    assistant と product_wish の行だけ。存在しなければ None（→ 404）。
    S3 アーカイブへは Stream の MODIFY として流れ、Athena で原因別の件数を後から出せる。
    """
    status = body.get('status')
    if status not in TRIAGE_STATUSES:
        raise ValueError(f"status must be one of {sorted(TRIAGE_STATUSES)}")
    cause = body.get('cause') or None
    if cause is not None and cause not in TRIAGE_CAUSES:
        raise ValueError(f"cause must be one of {sorted(TRIAGE_CAUSES)}")
    note = (body.get('note') or '').strip()
    ref = (body.get('ref') or '').strip()
    if len(note) > TRIAGE_NOTE_MAX:
        raise ValueError(f"note must be <= {TRIAGE_NOTE_MAX} chars")
    if len(ref) > TRIAGE_REF_MAX:
        raise ValueError(f"ref must be <= {TRIAGE_REF_MAX} chars")

    triage = {'status': status, 'by': actor, 'at': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')}
    if cause:
        triage['cause'] = cause
    if note:
        triage['note'] = note
    if ref:
        triage['ref'] = ref
    try:
        chatlogs_table.update_item(
            Key={'sessionId': session_id, 'messageId': message_id},
            UpdateExpression='SET #tr = :t',
            ConditionExpression=(
                'attribute_exists(sessionId) AND attribute_exists(messageId) '
                'AND (#role = :assistant OR #role = :wish)'
            ),
            ExpressionAttributeNames={'#tr': 'triage', '#role': 'role'},
            ExpressionAttributeValues={':t': triage, ':assistant': 'assistant', ':wish': 'product_wish'},
        )
    except ClientError as e:
        if e.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return None
        raise
    return triage


def validate_client_timing(body) -> dict:
    """POST /chat/client-timing の本文を検証し、ログに出す項目だけの辞書を返す。

    決めた項目以外のキーは読まない（ログにも出さない）。誤りは ValueError で、文面に受け取った値を入れない。
    整数の項目は bool を通さない（Python では True が int のため）。
    """
    if not isinstance(body, dict):
        raise ValueError('body must be a JSON object')
    client_request_id = body.get('clientRequestId')
    if not isinstance(client_request_id, str) or not CLIENT_REQUEST_ID_PATTERN.fullmatch(client_request_id):
        raise ValueError('clientRequestId must be a UUID')
    transport = body.get('transport')
    if not isinstance(transport, str) or transport not in CLIENT_TIMING_TRANSPORTS:
        raise ValueError('transport must be stream')
    outcome = body.get('outcome')
    if not isinstance(outcome, str) or outcome not in CLIENT_TIMING_OUTCOMES:
        raise ValueError('outcome must be one of ' + ', '.join(sorted(CLIENT_TIMING_OUTCOMES)))
    response_type = body.get('responseType')
    if response_type is not None and (
        not isinstance(response_type, str) or response_type not in CLIENT_TIMING_RESPONSE_TYPES
    ):
        raise ValueError('responseType must be one of '
                         + ', '.join(sorted(CLIENT_TIMING_RESPONSE_TYPES)) + ' or null')
    had_notice = body.get('hadNotice', False)
    if not isinstance(had_notice, bool):
        raise ValueError('hadNotice must be a boolean')
    timing = {
        'clientRequestId': client_request_id,
        'transport': transport,
        'outcome': outcome,
        'responseType': response_type,
        'hadNotice': had_notice,
    }
    for field in CLIENT_TIMING_MS_FIELDS:
        value = body.get(field)
        if value is not None and (
            isinstance(value, bool) or not isinstance(value, int)
            or not 0 <= value <= CLIENT_TIMING_MS_MAX
        ):
            raise ValueError(f'{field} must be an integer from 0 to {CLIENT_TIMING_MS_MAX} or null')
        timing[field] = value
    return timing


def log_client_timing(timing: dict) -> None:
    """検証済みの計測値を構造化ログに 1 行出す。userId・sessionId・本文・ヘッダーは出さない。"""
    print(json.dumps({
        'event': 'rag_client_timing',
        'schemaVersion': CLIENT_TIMING_SCHEMA_VERSION,
        **timing,
    }, separators=(',', ':')))


def _triage_path_ids(path: str, path_parameters: dict) -> tuple:
    """/chat/admin/messages/{sessionId}/{messageId}/triage から ID を取る（pathParameters 優先）。"""
    params = path_parameters or {}
    if params.get('sessionId') and params.get('messageId'):
        return unquote(params['sessionId']), unquote(params['messageId'])
    parts = [p for p in path.rstrip('/').split('/') if p]
    try:
        idx = parts.index('messages')
        return unquote(parts[idx + 1]), unquote(parts[idx + 2])
    except (ValueError, IndexError):
        return '', ''


def lambda_handler(event, context):
    """
    Handle chat management operations
    
    Routes:
    - GET /chat/sessions - List user sessions
    - GET /chat/sessions/{sessionId} - Get session details
    - DELETE /chat/sessions/{sessionId} - Delete session
    - GET /chat/sessions/{sessionId}/messages - Get session messages
    - PUT /chat/messages/{messageId}/feedback - Update message feedback
    - GET /chat/admin/failures - List bad / not_found / reformulated (admin only)
    - PUT /chat/admin/messages/{sessionId}/{messageId}/triage - Triage a failure / wish (admin only)
    - POST /chat/suggestions - Submit product wish (authenticated user)
    - GET /chat/admin/suggestions - List product wishes (admin only)
    - POST /chat/client-timing - Record display timings measured in the browser (authenticated user)
    """
    
    # CORS headers
    headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
    }
    
    http_method = 'unknown'
    resource = 'unknown'
    try:
        # Get route info
        http_method = event.get('httpMethod', event.get('requestContext', {}).get('http', {}).get('method'))
        path = event.get('path', event.get('rawPath', ''))
        resource = _chat_resource(path)
        path_parameters = event.get('pathParameters', {})
        query_parameters = event.get('queryStringParameters', {}) or {}
        requested_context = query_parameters.get('context')
        
        # Parse body if present
        body = {}
        if event.get('body'):
            if isinstance(event['body'], str):
                try:
                    body = json.loads(event['body'])
                except ValueError:
                    # 計測の受け口は JSON でない本文を 400 で返す（認証の確認の後で）。
                    # ほかの経路は今までどおり（500 に丸める）。
                    if resource != CLIENT_TIMING_ROUTE:
                        raise
                    body = None
            else:
                body = event['body']

        # 呼び出し元は必ず検証済みクレームから決める（クライアント申告値は使わない）
        caller_id = get_caller_id(event)
        if not caller_id:
            return {
                'statusCode': 401,
                'headers': headers,
                'body': json.dumps({
                    'error': 'Unauthorized',
                    'message': 'Authentication required'
                })
            }

        if requested_context not in (None, 'senpai'):
            return {
                'statusCode': 400,
                'headers': headers,
                'body': json.dumps({
                    'error': 'ValidationError',
                    'message': 'Unsupported history context',
                }),
            }
        if requested_context == 'senpai' and not (
            http_method == 'GET'
            and (path == '/chat/sessions' or ('/chat/sessions/' in path and path.endswith('/messages')))
        ):
            return {
                'statusCode': 400,
                'headers': headers,
                'body': json.dumps({
                    'error': 'ValidationError',
                    'message': 'context=senpai is supported only for history reads',
                }),
            }

        # 他人のセッションを指す要求は、存在有無を漏らさないよう一律 404 に丸める
        not_found = {
            'statusCode': 404,
            'headers': headers,
            'body': json.dumps({
                'error': 'NotFound',
                'message': 'Session not found'
            })
        }

        # Route: GET /chat/sessions - List user sessions
        if http_method == 'GET' and path == '/chat/sessions':
            if requested_context == 'senpai':
                if not is_admin(event):
                    return {
                        'statusCode': 403,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'Forbidden',
                            'message': 'Admin privileges required',
                        }),
                    }
                if query_parameters.get('mode') is not None:
                    return {
                        'statusCode': 400,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'ValidationError',
                            'message': 'mode cannot be combined with context=senpai',
                        }),
                    }
                sessions, complete = get_senpai_sessions_by_user(caller_id)
                return {
                    'statusCode': 200,
                    'headers': headers,
                    'body': json.dumps(
                        {'context': 'senpai', 'complete': complete, 'sessions': sessions},
                        cls=DecimalEncoder, ensure_ascii=False,
                    ),
                }
            # userId クエリパラメータは廃止。自分のセッションのみ返す。
            requested_mode = query_parameters.get('mode')
            if requested_mode not in (None, 'normal', 'law'):
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': 'Unsupported session mode',
                    }),
                }
            sessions = get_sessions_by_user(caller_id, mode=requested_mode)
            
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({'sessions': sessions}, cls=DecimalEncoder, ensure_ascii=False)
            }
        
        # Route: GET /chat/sessions/{sessionId}/messages - Get session messages
        elif http_method == 'GET' and '/messages' in path:
            session_id = path_parameters.get('sessionId')
            
            if not session_id:
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': 'sessionId is required'
                    })
                }

            if requested_context == 'senpai':
                if not is_admin(event):
                    return {
                        'statusCode': 403,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'Forbidden',
                            'message': 'Admin privileges required',
                        }),
                    }
                if query_parameters.get('mode') is not None:
                    return {
                        'statusCode': 400,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'ValidationError',
                            'message': 'mode cannot be combined with context=senpai',
                        }),
                    }
                if not _valid_senpai_conversation_id(session_id):
                    return {
                        'statusCode': 400,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'ValidationError',
                            'message': 'conversationId must be a UUID',
                        }),
                    }
                messages, complete = get_senpai_messages_by_user(caller_id, session_id)
                if not messages:
                    return not_found
                return {
                    'statusCode': 200,
                    'headers': headers,
                    'body': json.dumps({
                        'context': 'senpai',
                        'conversationId': session_id,
                        'complete': complete,
                        'readOnly': False,
                        'messages': messages,
                    }, cls=DecimalEncoder, ensure_ascii=False),
                }

            # admin は PDCA（失敗一覧からの照合）のため他ユーザーのセッションも
            # 「読み取りのみ」許可する。書き込み系（RAG 送信・削除・feedback）は
            # 従来どおり所有者限定のまま。
            is_owner = owns_session(session_id, caller_id)
            if not is_owner and not is_admin(event):
                return not_found

            messages = get_session_messages(session_id)
            if not is_admin(event) and any(
                'senpaiConversationId' in message
                or 'senpaiTurnId' in message
                or 'knowhow' in message
                for message in messages
            ):
                return not_found
            requested_mode = query_parameters.get('mode')
            if requested_mode not in (None, 'normal', 'law'):
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': 'Unsupported session mode',
                    }),
                }
            session_modes = {
                message.get('ragMode') or 'normal'
                for message in messages
                if message.get('role') in ('user', 'assistant')
            }
            if requested_mode and session_modes and session_modes != {requested_mode}:
                return {
                    'statusCode': 409,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'SessionModeMismatch',
                        'message': 'このチャットモードでは既存セッションを開けません',
                    }, ensure_ascii=False),
                }

            # 管理者の失敗一覧用の内部属性は、会話取得 API に載せない。
            public_messages = []
            for message in messages:
                public_message = dict(message)
                public_message.pop('clarificationQuestionMessageId', None)
                public_messages.append(public_message)
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps(
                    {'messages': public_messages, 'readOnly': not is_owner},
                    cls=DecimalEncoder, ensure_ascii=False)
            }
        
        # Route: DELETE /chat/sessions/{sessionId} - Delete session
        elif http_method == 'DELETE' and path_parameters.get('sessionId'):
            session_id = path_parameters.get('sessionId')

            if not owns_session(session_id, caller_id):
                return not_found

            deleted_count = delete_session(session_id)
            
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({
                    'message': f'Session deleted successfully',
                    'deletedCount': deleted_count
                })
            }
        
        # Route: PUT /chat/messages/{messageId}/feedback - Update feedback
        elif http_method == 'PUT' and '/feedback' in path:
            message_id = path_parameters.get('messageId')
            session_id = body.get('sessionId')
            feedback = body.get('feedback')
            reason = body.get('reason') or body.get('feedbackReason')
            comment = body.get('comment') or body.get('feedbackComment')
            
            if not all([message_id, session_id, feedback]):
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': 'messageId, sessionId, and feedback are required'
                    })
                }
            
            if feedback not in ['good', 'bad']:
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': 'feedback must be "good" or "bad"'
                    })
                }

            if reason is not None and reason != '':
                if feedback != 'bad':
                    return {
                        'statusCode': 400,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'ValidationError',
                            'message': 'reason is only allowed with feedback=bad'
                        })
                    }
                if reason not in FEEDBACK_REASONS:
                    return {
                        'statusCode': 400,
                        'headers': headers,
                        'body': json.dumps({
                            'error': 'ValidationError',
                            'message': f'reason must be one of: {", ".join(sorted(FEEDBACK_REASONS))}'
                        })
                    }
            else:
                reason = None

            if comment is not None and not isinstance(comment, str):
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': 'comment must be a string'
                    })
                }
            if isinstance(comment, str):
                comment = comment.strip() or None

            if not owns_session(session_id, caller_id):
                return not_found

            updated = update_message_feedback(
                session_id, message_id, feedback, reason=reason, comment=comment
            )
            if not updated:
                return {
                    'statusCode': 404,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'NotFound',
                        'message': 'Message not found'
                    })
                }
            emit_feedback_metric(feedback)

            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({
                    'message': 'Feedback updated successfully'
                })
            }

        # Route: GET /chat/admin/failures - bad / not_found 一覧（admin のみ）
        elif http_method == 'GET' and path.rstrip('/').endswith('/chat/admin/failures'):
            if not is_admin(event):
                return {
                    'statusCode': 403,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'Forbidden',
                        'message': 'Admin privileges required'
                    })
                }
            kind = query_parameters.get('kind') or 'all'
            try:
                limit = int(query_parameters.get('limit') or FAILURES_DEFAULT_LIMIT)
            except (TypeError, ValueError):
                limit = FAILURES_DEFAULT_LIMIT
            try:
                payload = list_failure_messages(
                    kind=kind, limit=limit,
                    since=query_parameters.get('since') or None,
                    until=query_parameters.get('until') or None,
                    triage=query_parameters.get('triage') or 'all',
                )
            except ValueError:
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({'error': 'ValidationError', 'message': 'since / until must be YYYY-MM-DD (JST)'})
                }
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps(payload, cls=DecimalEncoder, ensure_ascii=False)
            }

        # Route: PUT /chat/admin/messages/{sessionId}/{messageId}/triage - 振り分け（admin のみ）
        elif http_method == 'PUT' and '/chat/admin/messages/' in path and path.rstrip('/').endswith('/triage'):
            if not is_admin(event):
                return {
                    'statusCode': 403,
                    'headers': headers,
                    'body': json.dumps({'error': 'Forbidden', 'message': 'Admin privileges required'})
                }
            target_session, target_message = _triage_path_ids(path, path_parameters)
            if not (target_session and target_message):
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({'error': 'ValidationError', 'message': 'sessionId and messageId are required'})
                }
            try:
                triage = update_triage(target_session, target_message, body, caller_id)
            except ValueError as ve:
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({'error': 'ValidationError', 'message': str(ve)})
                }
            if triage is None:
                return {
                    'statusCode': 404,
                    'headers': headers,
                    'body': json.dumps({'error': 'NotFound', 'message': 'Message not found'})
                }
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({'sessionId': target_session, 'messageId': target_message, 'triage': triage}, ensure_ascii=False)
            }

        # Route: POST /chat/suggestions - 利用者の「こうなってほしい」
        elif http_method == 'POST' and path.rstrip('/').endswith('/chat/suggestions'):
            text = (body.get('text') or body.get('content') or '').strip()
            context_session_id = body.get('sessionId') or body.get('contextSessionId')
            context_rag_mode = None
            if context_session_id:
                # 他人のセッションのモードは読まない（所有者判定と同じ Query で取得）
                owned, context_rag_mode = get_session_owner_and_mode(context_session_id, caller_id)
                if not owned:
                    context_session_id = None
                    context_rag_mode = None
            try:
                saved = save_product_wish(caller_id, text, context_session_id, context_rag_mode)
            except ValueError as ve:
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': str(ve),
                    }),
                }
            return {
                'statusCode': 201,
                'headers': headers,
                'body': json.dumps({
                    'message': 'Suggestion received',
                    **saved,
                }, ensure_ascii=False),
            }

        # Route: POST /chat/client-timing - 画面で測った回答の表示時間（ログに 1 行出すだけ。DynamoDB は使わない）
        elif http_method == 'POST' and resource == CLIENT_TIMING_ROUTE:
            try:
                timing = validate_client_timing(body)
            except ValueError as ve:
                return {
                    'statusCode': 400,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'ValidationError',
                        'message': str(ve),
                    }),
                }
            # SECURITY: 呼び出し元（caller_id）は認証の確認にだけ使い、ログには出さない（突き合わせは clientRequestId）
            log_client_timing(timing)
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({'message': 'Timing recorded'}),
            }

        # Route: GET /chat/admin/suggestions - admin の改善要望一覧
        elif http_method == 'GET' and path.rstrip('/').endswith('/chat/admin/suggestions'):
            if not is_admin(event):
                return {
                    'statusCode': 403,
                    'headers': headers,
                    'body': json.dumps({
                        'error': 'Forbidden',
                        'message': 'Admin privileges required',
                    }),
                }
            try:
                limit = int(query_parameters.get('limit') or FAILURES_DEFAULT_LIMIT)
            except (TypeError, ValueError):
                limit = FAILURES_DEFAULT_LIMIT
            payload = list_product_wishes(limit=limit)
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps(payload, cls=DecimalEncoder, ensure_ascii=False),
            }
        
        else:
            return {
                'statusCode': 404,
                'headers': headers,
                'body': json.dumps({
                    'error': 'NotFound',
                    'message': 'Route not found'
                })
            }
        
    except ClientError as e:
        print(f"[chat] method={http_method or 'unknown'} resource={resource} {_safe_error_label(e)}")

        return {
            'statusCode': 500,
            'headers': headers,
            'body': json.dumps({
                'error': 'InternalServerError',
                'message': 'An unexpected error occurred'
            })
        }
    
    except Exception as e:
        print(f"[chat] method={http_method or 'unknown'} resource={resource} {_safe_error_label(e)}")
        return {
            'statusCode': 500,
            'headers': headers,
            'body': json.dumps({
                'error': 'InternalServerError',
                'message': 'An unexpected error occurred'
            })
        }
