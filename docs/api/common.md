---
status: production
last-verified: 2026-04-24
related-code: lambda/, infrastructure/
---

# API 共通仕様（エラーハンドリング・スロットリング）

> spec.md §7.4-7.5 から切り出し。全 API 共通のエラーレスポンス形式と API Gateway スロットリング設定をまとめる。

## エラーハンドリング戦略

### バックエンドエラー分類

**1. システムエラー (500系)**

> 最終検証: 2026-12-03 — Bedrock の生成のやり直しの行だけを、rag の app.py と単体テスト（tests/unit/test_rag_generation_timeout.py）と照合（未デプロイ。マージ・SAM デプロイ後に有効）。ほかの行は未検証

- Lambda実行エラー → CloudWatch Logs記録
- Bedrock の生成（rag の同期の回答）→ スロットリング・一時的な 5xx・接続の失敗は、最初を含め 5 回までやり直す（待ち時間は 1 秒または 50 ミリ秒を基準に倍々、ランダムな幅つき）。読み取りの時間切れはやり直さず 503 `GenerationTimeout`（詳細は [rag.md](rag.md) の「生成の時間切れは 503」）
- DynamoDB接続エラー → SDK自動リトライ

**2. ビジネスエラー (400系)**
- 入力検証エラー → 400 Bad Request
- 認証エラー → 401 Unauthorized
- 認可エラー → 403 Forbidden
- リソース上限 → 429 Too Many Requests

### 統一エラーレスポンス形式

```typescript
interface ErrorResponse {
  error: string;           // エラー種別
  message: string;         // ユーザー向けメッセージ
  code: string;            // エラーコード
  timestamp: string;       // ISO 8601
  requestId?: string;      // トレーシング用
}
```

**例:**
```json
{
  "error": "ValidationError",
  "message": "入力内容を確認してください",
  "code": "INVALID_INPUT",
  "timestamp": "2025-10-02T21:30:00Z",
  "requestId": "req-xxxxx"
}
```

### フロントエンドエラー表示

```typescript
interface ErrorDisplay {
  type: 'error' | 'warning' | 'info';
  title: string;
  message: string;
  recoverable: boolean;
  action?: {
    label: string;
    handler: () => void;
  };
}
```

**表示例:**
- 利用者に出す文は、画面が状態コードとサーバーの `error` の名前から決める。サーバー・API Gateway の本文（英語の文・例外の文）は、そのままは出さない。例外は、サーバーが利用者向けに日本語で書いた文で、チャットの送信では決めた `error` の名前（`InternalServerError`・`TooManyRequests`・`FeatureUnavailable` など。`chat-send-error.mjs` の一覧）の時だけ、その文を出す。文は「何が起きたか」と「次に何をすればよいか」を 1 つにまとめる（判定と文は `frontend/src/lib/chat-send-error.mjs`・`api-error-message.mjs`・`login-error.mjs`・`chat-page-messages.mjs`）
- 通信の失敗（応答が届かない）: 「通信できなかったため、〜できませんでした。ネットワークの接続と、社内のネットワークから接続しているかを確かめてから、〜してください。」の形（チャットの送信・資料を開く・お知らせ・管理画面・ログインで共通）。許可された回線の外では、ブラウザーの事前の確認の通信が拒まれて 403 が画面に届かず、通信の失敗に見えるため、社内のネットワークの確認を入れている
- 403（WAF・IP の許可の外など。ログインし直しても直らない）: チャットの送信・資料を開く・お知らせの画面（ホームと一覧）・管理画面の読み込みと保存では、ログイン画面へは送らず、社内のネットワークの確認と、管理者への問い合わせを案内する（会話の一覧・開く・削除の失敗は、状態コードで分けず、操作ごとの「少し待ってからやり直す」案内を出す。チャットの上のお知らせの帯は、失敗の理由を分けず「読み込めませんでした。チャットはこのまま使えます…再読み込みしてください」と出す）
- 429: 1 分ほど待ってからやり直す案内。504（API Gateway の 29 秒）: チャットでは、ページを再読み込みして会話の一覧から回答を確かめる案内。503・5xx: 少し待ってからやり直す案内
- 再試行のボタンは、チャットのエラーの帯には無い（文と閉じるボタンだけ）。送信に失敗した質問は入力欄に戻す。資料を開く画面には「もう一度開く」、画面いっぱいの案内（開いた時の失敗・404・想定外の失敗）には「再読み込み」や「ホームに戻る」を出す
- 画面を開いた時の確認（ログインの状態）が通信などで失敗した時: ログイン画面へは送らず（ログイン画面は開くとサインアウトするため）、「画面を読み込めませんでした。ネットワークの接続を確かめてから、ページを再読み込みしてください。」と出す。ログインが無い・切れたと分かった時だけ、ログイン画面へ移る
- セッション期限切れ（チャットで、質問の送信・会話一覧と履歴の読み込み・「じっくり調べる」の確認の API が 401 を返した時、またはトークンが取れない時）: ログイン画面へ移り、「ログインの有効期限が切れました。再度ログインしてください。」と表示する。会話の削除・評価の送信は対象外で、その場に失敗の表示を出す

> 最終検証: 2026-12-03 — 表示例の箇条書きを、画面のコード（`frontend/src/app/chat/page.tsx`・`frontend/src/app/login/page.tsx`・`frontend/src/lib/` の上の 4 つのモジュール・`documents.ts`・`auth-helpers.ts`）と単体テストで確認。手元の画面（API の応答を差し替え）でも 30 場面を確かめた。共有 dev の実画面は未確認。上の `ErrorDisplay` の型（title・recoverable・action）は実装に無く、エラー分類と統一エラーレスポンス形式とあわせて再検証していない

## API Gateway スロットリング設定

**想定負荷:**
- 同時接続: 20人
- 登録ユーザー: 100人
- 平均クエリ: 10件/人/日 = 1,000件/日 = 約40件/時

**スロットリング設定:**

| API | バースト | 定常レート | 用途 |
|-----|---------|-----------|------|
| 認証API | 50 req/sec | 10 req/sec | ログイン・認証 |
| RAG処理API | 20 req/sec | 5 req/sec | RAGクエリ |
| チャット管理API | 50 req/sec | 10 req/sec | 履歴取得 |

**WAF レート制限**（正: `infrastructure/sam/security-waf-template.yaml` の `PerUserLimit*` と `PerUserRateWindowSec`）:
- **利用者（Authorization ヘッダ）ごと・1 分あたりの既定の上限**（超過時 **429**）。同一 NAT の社内 IP 全体を巻き込まないため **IP 単位のレート制限は設けない**（許可 IP リストで 403 のみ）

  | 対象 | 上限（1 分） | パラメータ |
  |------|-------------|-----------|
  | 質問の送信（RAG API の `POST /rag/query`・`POST /rag/query/stream`） | 10 回 | `PerUserLimitQuestion` |
  | RAG API のほかの経路 | 20 回 | `PerUserLimitRagOther` |
  | チャット API | 40 回 | `PerUserLimitChat` |
  | お知らせ・管理の集計の API | 20 回 | `PerUserLimitApp` |
  | トラブルシューティングの API | 20 回 | `PerUserLimitTroubleshooting` |
  | 資料の登録（お試し）の API | 60 回 | `PerUserLimitMaterials` |
  | WebACL が付いている API 全部の合計 | 100 回 | `PerUserLimitTotal` |

- 対象ごとの上限と合計の上限は別々に数え、どちらかを超えると 429 になる。対象ごとの上限で止めたリクエストは、合計には数えない（合計のルールは最後に評価する）。`Authorization` ヘッダーの無いリクエスト（CORS の事前確認・ログイン）は、どの上限にも数えない
- 上の表に無い API（WebACL は付いているが対象ごとのルールが無いもの）には、合計の上限だけが効く
- 2026-12-19: 上記テンプレートと突合（既定値と、単体テスト `tests/unit/test_waf_rate_limits.py`）。実環境でパラメータを上書きしている場合はデプロイ記録を正とする
