"""回答の途中経過を外へ出す口（ストリーミング）。docs/design-2026-11-20-rag-streaming.md 3 章。

イベントは Server-Sent Events の形（`event: 名前` と `data: JSON` の 2 行と空行）。
書き込み先は呼び出し側が渡す（stream_app は HTTP の応答、テストは一覧）。
質問文・回答の本文をログに出さない（ここでは何も print しない）。
"""
import json
import threading
import time
from decimal import Decimal

PING = b': ping\n\n'
# エッジ最適化型の API Gateway は無通信 30 秒で切る。その 3 分の 1 で空の行を送る。
PING_IDLE_SECONDS = 10.0
# delta の種別。'notice' は AI が作った本文ではない定型の注記（機種未指定の注意書きなど）。
# 種別なし（None）が生成本文。画面は種別で「生成本文の初文字」を見分ける（設計 §6.5）。
DELTA_KIND_NOTICE = 'notice'
DELTA_KINDS = frozenset({DELTA_KIND_NOTICE})


def _json_default(value):
    if isinstance(value, Decimal):
        return float(value)
    raise TypeError(f'not JSON serializable: {type(value).__name__}')


def format_event(name: str, data) -> bytes:
    """1 つのイベントをバイト列にする。data は 1 行の JSON（改行は JSON の中で \\n になる）。"""
    payload = json.dumps(data, ensure_ascii=False, separators=(',', ':'), default=_json_default)
    return f'event: {name}\ndata: {payload}\n\n'.encode('utf-8')


class ProgressSink:
    """途中経過を出す口。最初の emit でストリームを始め、書けなくなったら黙って閉じる。

    書けなくなっても例外を出さない: 利用者が止めた・回線が切れた後も、回答の保存まで走り切るため。
    """

    def __init__(self, write, on_start=None, clock=time.monotonic):
        self._write = write
        self._on_start = on_start
        self._clock = clock
        self._lock = threading.Lock()
        self._created = clock()
        self._last_write = self._created
        self.started = False
        self.closed = False
        self.first_event_ms = None
        self.first_delta_ms = None
        self.first_answer_delta_ms = None
        self.delta_chars = 0

    def _send(self, data: bytes) -> None:
        # 呼び出し側でロックを取っていること
        if self.closed:
            return
        try:
            if not self.started:
                self.started = True
                if self._on_start is not None:
                    self._on_start()
            self._write(data)
            self._last_write = self._clock()
        except OSError:
            self.closed = True

    def emit(self, name: str, data) -> None:
        """イベントを 1 つ送る。JSON にできない値が混じっていても例外を出さない。

        途中経過は表示のためのもので、ここで失敗させると回答の保存まで届かなくなる。
        組み立てに失敗した 1 件は送らず、イベントの名前と例外の種類だけを記録する（中身は出さない）。
        """
        try:
            payload = format_event(name, data)
        except (TypeError, ValueError) as error:
            print(json.dumps({'event': 'stream_emit_failed', 'name': str(name),
                              'errorType': type(error).__name__}, separators=(',', ':')))
            return
        with self._lock:
            if self.first_event_ms is None:
                self.first_event_ms = int((self._clock() - self._created) * 1000)
            self._send(payload)

    def delta(self, text: str, kind: str | None = None) -> None:
        """回答本文の続き。空文字は送らない。

        kind='notice' は定型の注記で、data は {"text": ..., "kind": "notice"}。種別なし（生成本文）は
        今までどおり {"text": ...}（古い画面は kind を見ずに本文として表示するので、どちらも表示は同じ）。
        受け付ける kind は None と 'notice' だけ。それ以外は種別なしとして扱う（ここで例外を出すと
        回答の保存まで届かなくなるため。呼び出し側の値はテストで固定する）。

        first_delta_ms は種別を問わず最初の delta、first_answer_delta_ms は種別なしの最初の delta の時点。
        """
        if not text or not isinstance(text, str):
            return
        if kind not in DELTA_KINDS:
            kind = None
        with self._lock:
            elapsed = int((self._clock() - self._created) * 1000)
            if self.first_delta_ms is None:
                self.first_delta_ms = elapsed
            if kind is None and self.first_answer_delta_ms is None:
                self.first_answer_delta_ms = elapsed
            self.delta_chars += len(text)
            data = {'text': text} if kind is None else {'text': text, 'kind': kind}
            self._send(format_event('delta', data))

    def ping_if_idle(self, idle_seconds: float = PING_IDLE_SECONDS) -> bool:
        """始まっていて、idle_seconds 以上なにも送っていなければ空の行を送る。"""
        with self._lock:
            if not self.started or self.closed:
                return False
            if self._clock() - self._last_write < idle_seconds:
                return False
            self._send(PING)
            return True

    def close(self) -> None:
        with self._lock:
            self.closed = True
