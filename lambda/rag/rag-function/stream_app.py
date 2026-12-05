"""POST /rag/query/stream の入口。Lambda Web Adapter の後ろで動く小さな HTTP サーバー。

docs/design-2026-11-20-rag-streaming.md。処理の本体は app.handle_stream_request（同期の
POST /rag/query と同じ handle_rag_request）で、ここは HTTP とイベントの受け渡しだけを受け持つ。

- 入力の誤り・所有者の不一致などで、途中経過を 1 つも出さずに終わった応答は、そのまま通常の
  HTTP 応答（400・403 など）として返す
- 途中経過を出した後は 200 のストリームになり、最後に done（同期の 200 の本文と同じ）か error を送る
"""
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import stream_events

PORT = int(os.environ.get('PORT', '8080'))
MAX_BODY_BYTES = 256 * 1024
STREAM_PATH_SUFFIX = '/rag/query/stream'
_app = None


def rag_app():
    """app.py は読み込みが重い（boto3 のクライアントを作る）。最初の要求かサーバー起動時に 1 回だけ読む。"""
    global _app
    if _app is None:
        import app as loaded
        _app = loaded
    return _app


def build_event(method: str, path: str, headers, body: str) -> dict:
    """Web Adapter が渡す HTTP の要求を、API Gateway のプロキシ統合と同じ形のイベントに戻す。

    SECURITY: 利用者の識別（requestContext.authorizer.claims）は、Web Adapter が API Gateway の
    イベントから作る x-amzn-request-context だけから取る。外から同じ名前のヘッダーを送っても
    Web Adapter が上書きする（2026-11-20 に使い捨てスタックで確認）。要求の本文からは取らない。
    """
    try:
        request_context = json.loads(headers.get('x-amzn-request-context') or '{}')
    except ValueError:
        request_context = {}
    if not isinstance(request_context, dict):
        request_context = {}
    return {
        'httpMethod': method,
        'path': path,
        'resource': request_context.get('resourcePath') or '',
        'requestContext': request_context,
        'body': body,
        'isBase64Encoded': False,
    }


def build_context(headers):
    """Web Adapter が渡す Lambda の実行情報（x-amzn-lambda-context）から、最小の context を作る。"""
    try:
        raw = json.loads(headers.get('x-amzn-lambda-context') or '{}')
    except ValueError:
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    deadline_ms = raw.get('deadline')

    def remaining_ms():
        if isinstance(deadline_ms, (int, float)):
            return max(0, int(deadline_ms - time.time() * 1000))
        return 0

    return SimpleNamespace(
        aws_request_id=raw.get('request_id') or '',
        invoked_function_arn=raw.get('invoked_function_arn') or '',
        get_remaining_time_in_millis=remaining_ms,
    )


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        # 既定のアクセスログは URL を出す。記録は app の構造化ログ（rag_request）に任せる。
        pass

    # --- 通常の応答 ---
    def _plain(self, status: int, headers: dict, body: str) -> None:
        data = (body or '').encode('utf-8')
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        # Web Adapter の起動確認（既定で GET /）。それ以外の GET は受けない
        # （エッジ最適化型は、応答の遅い GET を裏で 3 回まで実行し直す）。
        if self.path == '/':
            self._plain(200, {'Content-Type': 'text/plain'}, 'ok')
        else:
            self._plain(405, {'Content-Type': 'application/json'}, '{"message":"Method Not Allowed"}')

    # --- ストリーム ---
    def _start_stream(self) -> None:
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Transfer-Encoding', 'chunked')
        self.end_headers()

    def _write_chunk(self, data: bytes) -> None:
        self.wfile.write(b'%x\r\n' % len(data) + data + b'\r\n')
        self.wfile.flush()

    def do_POST(self):
        path = self.path.split('?', 1)[0]
        if not path.endswith(STREAM_PATH_SUFFIX):
            self._plain(404, {'Content-Type': 'application/json'}, '{"message":"Not Found"}')
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY_BYTES:
            # 読まずに返すと送り手側で接続が切れるので、捨てながら読み切ってから断る
            remaining = max(length, 0)
            while remaining > 0:
                skipped = self.rfile.read(min(remaining, 65536))
                if not skipped:
                    break
                remaining -= len(skipped)
            self._plain(413, {'Content-Type': 'application/json',
                              'Access-Control-Allow-Origin': '*'},
                        '{"message":"Request body is too large"}')
            return
        body = self.rfile.read(length).decode('utf-8', 'replace') if length else ''
        event = build_event('POST', path, self.headers, body)
        context = build_context(self.headers)
        sink = stream_events.ProgressSink(self._write_chunk, on_start=self._start_stream)

        finished = threading.Event()

        def keep_alive():
            while not finished.wait(1.0):
                sink.ping_if_idle()

        pinger = threading.Thread(target=keep_alive, daemon=True)
        pinger.start()
        try:
            response = rag_app().handle_stream_request(event, context, sink)
        finally:
            finished.set()
            pinger.join(timeout=2.0)

        status = int((response or {}).get('statusCode') or 500)
        if not sink.started:
            self._plain(status, (response or {}).get('headers') or {}, (response or {}).get('body') or '')
            return
        try:
            payload = json.loads((response or {}).get('body') or '{}')
        except ValueError:
            payload = {}
        sink.emit('done' if status == 200 else 'error', payload)
        sink.close()
        try:
            self.wfile.write(b'0\r\n\r\n')
            self.wfile.flush()
        except OSError:
            pass


def main():
    rag_app()  # 起動確認に答える前に読み込みを済ませる（最初の要求を遅くしない）
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()


if __name__ == '__main__':
    main()
