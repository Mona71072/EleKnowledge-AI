"""chat-management の管理画面一覧のテスト用: 日別 GSI（metricDayShard-timestamp-index）を Query する低レベル client の代役。

- 行は metricDayShard（無ければ timestamp と messageId から書込み側と同じ規則で作る）ごとに持つ
- FilterExpression は評価しない（評価は DynamoDB 側。式の中身は呼び出しの記録で確かめる）
- page_size を渡すと LastEvaluatedKey でページを分ける
- scan を呼ぶと失敗させる（一覧が Scan に戻っていないことの確認）
"""
from datetime import date
from decimal import Decimal
import json
import threading

from boto3.dynamodb.types import TypeDeserializer, TypeSerializer

_SER = TypeSerializer()
_DES = TypeDeserializer()


class FakeChatlogsGsiClient:
    def __init__(self, mod, items=(), page_size=None):
        self._mod = mod
        self.page_size = page_size
        # DynamoDB は Limit ちょうどで止めたページに、残りが無くても LastEvaluatedKey を付けることがある
        self.key_on_full_page = False
        self.partitions = {}
        self.calls = []
        self._lock = threading.Lock()
        for item in items:
            self.add(item)

    def add(self, item):
        # DynamoDB の数は Decimal（テストの float をそのまま渡せるようにする）
        item = json.loads(json.dumps(item), parse_float=Decimal)
        if 'metricDayShard' not in item:
            ts = self._mod.chatlog_metric_keys.parse_chatlog_timestamp(item['timestamp'])
            item.update(self._mod.chatlog_metric_keys.metric_day_keys(ts, item['messageId']))
        rows = self.partitions.setdefault(item['metricDayShard'], [])
        rows.append({k: _SER.serialize(v) for k, v in item.items()})
        rows.sort(key=lambda r: r.get('timestamp', {}).get('S', ''))

    def query(self, **kwargs):
        with self._lock:
            self.calls.append(kwargs)
        pk = _DES.deserialize(kwargs['ExpressionAttributeValues'][':pk'])
        rows = self.partitions.get(pk, [])
        start = int((kwargs.get('ExclusiveStartKey') or {}).get('i', {}).get('N', 0))
        page = self.page_size or len(rows)
        if kwargs.get('Limit'):
            page = min(page, kwargs['Limit'])   # Limit は読む（評価する）行数の上限
        end = min(len(rows), start + page)
        resp = {'Items': rows[start:end], 'ScannedCount': end - start, 'Count': end - start}
        full_page = bool(kwargs.get('Limit')) and end - start == kwargs['Limit']
        if end < len(rows) or (self.key_on_full_page and full_page):
            resp['LastEvaluatedKey'] = {'i': {'N': str(end)}}
        return resp

    def scan(self, **kwargs):  # pragma: no cover - 呼ばれたら失敗
        raise AssertionError('admin lists must not Scan chatlogs')

    # ---- 呼び出しの記録を読むための補助
    def partition_keys(self):
        return [_DES.deserialize(c['ExpressionAttributeValues'][':pk']) for c in self.calls]

    def days_read(self):
        return sorted({key.split('#')[0] for key in self.partition_keys()}, reverse=True)


def install(mod, items=(), today=date(2026, 9, 30), page_size=None):
    """mod の chatlogs_client を代役に替え、「今日」を固定する。"""
    fake = FakeChatlogsGsiClient(mod, items, page_size=page_size)
    mod.chatlogs_client = fake
    mod._today_jst = lambda: today
    return fake
