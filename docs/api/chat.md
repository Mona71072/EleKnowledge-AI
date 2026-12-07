---
status: production
phase: 2
last-verified: 2026-09-09
related-code: lambda/chat/, frontend/src/app/chat/, frontend/src/app/admin/failures/, frontend/src/lib/chat-failures.ts
---

> **frontmatter の `status: production`:** 2026-09-10 以前から運用中の節を指す。2026-09-11 以降に追加した節は develop マージと SAM デプロイ前 — 各節の「最終検証」行を正とする。

# チャット管理API

## develop 法令チャットの追加仕様

> 最終検証: 2026-10-09 — #155 / #156を含むdevelop `b8070f56`のコードとPRコメントを照合。AWS反映・利用者向けE2Eは未確認。

法令モード（`mode=law`）、法令出典、モード別履歴の追加契約は[法令チャットAPI補足](legal-chat.md)を参照する。この追加は既存devのプレリリース向けであり、本番提供を意味しない。通常モードの既存契約は以下を参照する。

> Phase 2 のチャットセッション管理エンドポイント。

**Base URL:** Phase 2 `ChatApiUrl` output, e.g. `https://{api-id}.execute-api.{region}.amazonaws.com/{env}`

認可: Cognito Authorizer（ID トークン）。セッション操作は **呼び出し元 sub の所有セッションのみ**（ボディ／クエリの userId は使わない）。

## GET /chat/sessions

> 最終検証: 2026-09-22 — #84 実装（sessionTitle は非同期完了後。それまでは最初のユーザー質問）

セッション一覧取得（自分の分のみ）

各セッションは `sessionId` / `title` / `messageCount` / `createdAt`（最古メッセージ）/ `lastMessageTime`（最新メッセージ）/ `ttl` / `daysUntilDeletion` を返す。`wish-` で始まるセッション（改善要望）は含めない。

**`title` の決め方**（優先順に採用。2026-09-09 更新）:

1. メッセージに保存された `sessionTitle` — RAG が**最初のやりとりの非同期処理で書いた**見出し（完了前は未保存。その間は 2。[`docs/api/rag.md`](./rag.md) の `sessionTitle` 参照）
2. そのセッションの**最初のユーザー質問**（見出し生成前の既存セッション・生成失敗時）
3. 最古メッセージの本文 — 先頭の「※」注意書き段落と Markdown の見出し・強調記号を除いて先頭50文字

> **WHY:** 直近メッセージ（多くは AI 回答）の先頭50文字を使っていたため、機種未指定時に回答冒頭へ付く「※機種未指定のため、一般資料…」で一覧が埋まり、会話を判別できなかった（PR #84）。注意書き自体は断定防止のため回答に残す。

## GET /chat/sessions/{sessionId}/messages

> 最終検証: 2026-11-26 — `get_session_messages` と照合（`retrievalTrace` の除外は PR #209、`clientRequestId` は #255。どちらも未デプロイ）

メッセージ一覧。各メッセージに `retrievalTrace`（検索トレース）は**含めない**（サーバー側で除外。管理者が呼んでも同じ）。

assistant の行に `clientRequestId` があれば、そのまま返す（2026-11-26 追加、#255）。`POST /rag/query`・`POST /rag/query/stream` の要求で画面が送った ID で、画面は 504 や通信の途切れの後、同じ ID の回答の行があるかを見て読み直す（[rag.md](rag.md) の `clientRequestId`）。この項目が入る前に保存された行と、ID を送らない経路の行には無い。所有者の確認（JWT 由来の `userId`。他人の会話は 404、管理者は読み取りのみ）は変わらない。

## DELETE /chat/sessions/{sessionId}
論理削除（`deleted` フラグ。TTL と Stream→S3 アーカイブで保全）

## PUT /chat/messages/{messageId}/feedback
👍 / 👎。セッション所有者のみ。  
成功定義に合わせ、UI の 👍＝「疑問が解けた」、👎理由で **何がダメだったか** を採取する。

**Request:**
```json
{
  "sessionId": "session_xxxxx",
  "feedback": "bad",
  "reason": "unresolved",
  "comment": "（任意・最大200文字）"
}
```

| フィールド | 必須 | 説明 |
|---|---|---|
| `sessionId` | yes | 対象セッション |
| `feedback` | yes | `good` \| `bad` |
| `reason` | no | `bad` のときのみ。下記のいずれか |
| `comment` | no | 自由記述（任意） |

**`reason`（新規）**

| 値 | UI 文言 | 意味 | 直す場所の目安 |
|---|---|---|---|
| `wrong_doc` | 資料が違う | 候補が別物 | 検索・フィルタ・KB |
| `unresolved` | 疑問が解けない | 資料は出た／見たが判断材料にならなかった | **決め打ちしない**。failures で人手振り分け（検索／snippet／作文／聞き返し／KB欠落） |
| `bad_answer` | 回答がおかしい | 断定・誤要約など作文の問題 | プロンプト・弱ゲート |
| `other` | その他 | 上記以外 | 人が見る |

- `wrong_page`（頁が違う）は **新規 400**（頁誘導仕様ではない）。旧データは failures で「頁が違う（旧）」表示可
- `good` のときは既存の `feedbackReason` / `feedbackComment` をクリアする
- `reason` なしの `bad` も有効（ワンタップ後に理由を選ばなくても信号は残る）
- CloudWatch EMF（`EleKnowledge/Feedback`）へ件数を送出

## GET /chat/admin/failures

> 最終検証: 2026-12-03 — 読み方（日別 GSI の Query）と `scannedCount` / `incomplete` / `note` を実装・単体テストと照合。共有 dev の実データで Scan との結果一致を確認済み（未配備）
> 最終検証: 2026-11-12 — `traceSummary` を PR #209 の `trace_summary` と照合（未デプロイ）
> 最終検証: 2026-10-02 — #104レビュー指摘を反映し、言い換え条件に資料クリックなし（`documentOpens = 0`）を追記（未デプロイ）

失敗一覧（**admin グループのみ**。UI ガードだけでは不十分・サーバー側 403）

**Query:**
- `kind` = `all` \| `bad` \| `not_found` \| `reformulated`（既定 `all` = bad + not_found。`reformulated` は「言い換え」＝回答直後に次の質問が来て 👍 が無く、資料クリック（`documentOpens`）が 0 のもの）
- `limit` = 1〜100（既定 50）
- `since` / `until` = `YYYY-MM-DD`（**JST の日付**、両端含む。不正な形式は 400）
- `triage` = `open` \| `in_progress` \| `done` \| `wontfix` \| `all`（既定 `all`。`open` は triage 未設定も含む）

**Response（抜粋）:**
```json
{
  "failures": [
    {
      "sessionId": "session_xxxxx",
      "messageId": "msg_xxxxx",
      "timestamp": "2026-07-29T12:00:00",
      "signals": ["bad"],
      "responseType": "pages",
      "feedback": "bad",
      "feedbackReason": "wrong_doc",
      "userQuery": "火災管制の解除条件は？",
      "queryFilters": { "modelType": "AXIEZ" },
      "topDocuments": ["C-123.pdf"],
      "assistantPreview": "...",
      "opened": 2,
      "reformulated": false,
      "triage": { "status": "in_progress", "cause": "snippet", "note": "表崩れ", "ref": "#112", "by": "sub-...", "at": "..." },
      "traceSummary": null,
      "hints": ["資料は開かれた（2 件）→ 検索は当たり、snippet か作文"]
    }
  ],
  "count": 1,
  "matchedCount": 1,
  "truncated": false,
  "scannedCount": 120,
  "incomplete": false,
  "kind": "all",
  "since": "2026-09-23",
  "until": "2026-09-23",
  "triage": "all",
  "note": "hot window (TTL〜60日)。日別 GSI を新しい日から日ごとに Query。"
}
```

| 追加フィールド | 意味 |
|---|---|
| `signals` | `bad` / `not_found` に `reformulated` が加わることがある |
| `opened` | 引用文書を開いた回数（chatlogs `documentOpens`） |
| `reformulated` | `reformulatedAt` があり、👍 も資料クリックも無い |
| `triage` | 振り分け。未設定は `{ "status": "open", "cause": null, "note": null, "ref": null, "by": null, "at": null }` |
| `traceSummary` | 検索トレースの要約（トレース本体は返さない）。トレースが無い行（配備前の回答など）は `null`。`mergedCount`＝重複を統合し機種スコープ外を除いた後の候補数（採用＋閾値未満＋上限超過）、`selectedCount`＝AI に渡した根拠の数、`excludedByModelScope`＝機種スコープで除外した数、`topScore`＝検索スコアの最大値、`inputTokens` / `outputTokens`＝生成のトークン数、`latencyMs`＝`{ retrieve: 検索の合計, generate: 生成, total: 全体 }`（ミリ秒） |
| `hints` | 機械的な手がかり（判断ではない）。機種スコープ除外 / 上位スコアが弱い（仮 0.45）/ 資料は開かれた / 言い換え後に評価なし / カテゴリ過絞り / 聞き返し後 |

`count` は返却件数、`matchedCount` は今回読んだ範囲の一致件数（`limit` 適用前）です。`truncated` は一致件数が `limit` を超えたこと、`scannedCount` は読んだ行数（絞り込み前）、`incomplete` は読み取り行数の上限（2,500 行）に達したため、読み残しがあるかもしれないことを示します（ちょうど上限で読み終えた時も、最後まで読めたことを確かめられなければ `true`）。新しい日から読むため、読み残しがある場合に欠けるのは、日の境目で止まった時は古い日の分、日の途中で止まった時はその日の一部（欠ける行は古い順とは限らない）とそれより前の日です。どちらで止まったかは `note` に出します。`incomplete=true` の場合、`matchedCount` は全件数としては扱えません。

実装メモ: chatlogs の日別 GSI（`metricDayShard-timestamp-index`）を、期間の日ごとに全シャード Query + Filter する（Scan は使わない。issue #130）。読むのは今日から「保存期間（TTL 60 日）＋削除待ちの余裕 7 日」前までで、`since` / `until` の無い端はここで区切る。明示した端もこれより前は読まず（大昔の日付で Query が数千回になるのを防ぐ）、区切った時は `note` に区切った日と実際に読んだ期間を出す。余裕の 7 日は、DynamoDB が期限切れの行を「通常は数日以内に」消すとだけ書いているため。`queryFilters` は RAG Lambda が assistant 行に保存する（2026-07-29〜）。

**改善提案パネル（v0）:** `/admin/failures` 上部で failures レスポンスをクライアント集計し定型提案を表示。`GET /chat/admin/improvement-summary` は**未実装**（後続）。設計: [design-2026-07-29-improvement-proposals.md](../design-2026-07-29-improvement-proposals.md)

## PUT /chat/admin/messages/{sessionId}/{messageId}/triage

> 最終検証: 2026-09-11 — 設計 design-2026-09-10-dashboard-v2.md と実装 PR #110 / #111 / #112 / #114 のコードと突合（実環境は未デプロイ）

失敗・要望の振り分けを保存する（**admin のみ**）。対象は `role=assistant` と `role=product_wish` の行。存在しなければ 404。

**Request:**
```json
{ "status": "done", "cause": "search", "note": "年度で絞ると落ちる。ゴールデンに追加", "ref": "G017" }
```

| フィールド | 必須 | 説明 |
|---|---|---|
| `status` | yes | `open` \| `in_progress` \| `done` \| `wontfix` |
| `cause` | no | `search` \| `snippet` \| `writing` \| `clarify` \| `kb_missing` \| `scope` \| `user` \| `other` |
| `note` | no | 200 字まで |
| `ref` | no | 100 字まで（#issue / ゴールデン ID / commit） |

**Response (200):** `{ "sessionId", "messageId", "triage": { ...上記 + "by": "<sub>", "at": "<ISO>" } }`

- 行は `triage` 属性に **置き換え**で保存する（前回の cause / note / ref は送らなければ消える。画面は下書きを埋めてから送る）
- Stream → S3 アーカイブへ MODIFY として流れるため、Athena で原因別の件数や対応までの日数を後から出せる
- 設計: [design-2026-09-10-dashboard-v2.md](../design-2026-09-10-dashboard-v2.md) §9.4

## POST /chat/suggestions
> 最終検証: 2026-10-09 — product wish の ragMode を追加

利用者の「こうなってほしい」自由記述（認証必須）。👎 とは別系統。

**Request:**
```json
{
  "text": "候補資料をもっと上に出してほしい",
  "sessionId": "session_xxxxx"
}
```

| フィールド | 必須 | 説明 |
|---|---|---|
| `text` | yes | 1〜1000 文字 |
| `sessionId` | no | 関連チャットセッション（所有する場合のみ保存） |

- chatlogs に `role=product_wish` として保存（`sessionId=wish-{sub}`）
- `sessionId` が所有セッションのときは、そのセッションのモードを `contextRagMode`（`normal` / `law`）として併せて保存する。他人のセッションや取得できない場合は保存しない（一覧では `normal` 扱い）
- チャット履歴一覧には出さない

## GET /chat/admin/suggestions
> 最終検証: 2026-12-03 — 読み方（日別 GSI の Query・`limit` 件で止める）を実装・単体テストと照合（未配備）
> 最終検証: 2026-10-09 — product wish の ragMode を追加

改善要望一覧（**admin のみ**）

**Query:** `limit` = 1〜100（既定 50）

**Response（抜粋）:**
```json
{
  "wishes": [
    {
      "sessionId": "wish-sub-...",
      "messageId": "wish-1730...",
      "userId": "sub-...",
      "text": "機種なしでも検索してほしい",
      "timestamp": "2026-07-29T12:00:00",
      "contextSessionId": "session_xxxxx",
      "ragMode": "law",
      "triage": { "status": "open" }
    }
  ],
  "count": 1
}
```

- 日別 GSI を今日から遡って日ごとに Query し、`limit` 件に届いた日か、読む範囲の端（保存期間 60 日＋削除待ちの余裕 7 日）で止める（Scan は使わない）。`scannedCount` / `incomplete` / `note` の意味は failures と同じ
- `ragMode` は関連セッションのモード（`law` のみ `law`、それ以外・記録なしは `normal`）。法令モードのセッションを開くリンクに `mode=law` を付けるために使う
- `sessionId` と `triage` は 2026-09-11 に追加（PR #114）。要望の既読 / 対応済みは上記 PUT triage で保存する（`in_progress` = 既読）

## POST /chat/client-timing

> 最終検証: 2026-11-26 — `lambda/chat/chat-management/app.py` の `validate_client_timing`・`log_client_timing` と単体テスト（`tests/unit/test_chat_client_timing.py`）、`phase2-template.yaml` の経路と照合。develop マージ・SAM デプロイ前。実環境（API Gateway・CloudWatch）では未確認

画面で測った回答の表示時間を 1 件受け取り、構造化ログに 1 行出す（#255。設計 [design-2026-11-20-rag-streaming.md](../design-2026-11-20-rag-streaming.md) §6.5「計測の起点と終点」。設計書は #245 で `develop` に入る）。DynamoDB には書かない。SLO を、利用者が画面で待つ時間で判定するための記録。

- 認証: ほかの `/chat/*` と同じ Cognito のオーソライザー。呼び出し元は認証の確認にだけ使い、**ログには出さない**。
- 画面は、ストリーミングの送信（`POST /rag/query/stream`）1 回につき 1 回だけ送る。既定はオフで、環境変数 `NEXT_PUBLIC_RAG_CLIENT_TIMING=on` の時だけ送る。送信の失敗は握りつぶし、回答の表示に影響させない。
- 起点は、画面で送信の処理を始めた時点（トークンの取得より前）。値は起点からの経過ミリ秒。

**Request:**
```json
{
  "clientRequestId": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "transport": "stream",
  "outcome": "done",
  "responseType": "pages",
  "hadNotice": true,
  "httpStartMs": 3,
  "acceptedMs": 420,
  "firstAnswerTextMs": 2150,
  "doneMs": 6400
}
```

| 項目 | 型 | 内容・検証 |
|---|---|---|
| `clientRequestId` | string・必須 | その送信の `clientRequestId`（UUID）。サーバーの `rag_request` のログ行と突き合わせる |
| `transport` | string・必須 | `stream` だけ |
| `outcome` | string・必須 | `done`（最後まで届いた）/ `interrupted`（途中で切れた）/ `unconfirmed`（質問が届いたか分からない）/ `stopped`（利用者が止めた）/ `fallback`（経路が無い・対象の外で同期へ切り替えた）/ `error` |
| `responseType` | string か null | `pages` / `clarify` / `not_found` / null。省略は null |
| `hadNotice` | boolean | 定型の注記（`delta` の `kind: "notice"`）があったか。省略は false。null は不可 |
| `httpStartMs` | 整数か null | HTTP の送信を始めるまで |
| `acceptedMs` | 整数か null | ① 受付の表示まで。最初の `stage` の `accepted` を受けた分が、画面に描かれた時点。同じ描画で次の段階（検索の開始など）まで進んでいれば、その表示が出た時点になる（利用者が最初の反応を見た時点） |
| `firstAnswerTextMs` | 整数か null | ② 生成本文の初文字の表示まで（注記を除く）。聞き返し・該当なしは null |
| `doneMs` | 整数か null | ③ 全文の表示まで。`done` を受けて全文を画面に描いた時点（応答の接続が閉じた時点ではない） |

- ミリ秒の項目は 0〜600000 の整数。小数（`100.0` を含む）・真偽・文字列・負数・範囲外は 400。測れなかった時点は null。
- 表に無いキーは読まない（ログにも出さない）。質問文・回答・`sessionId`・`userId` は送らない。

**Response:** `200 {"message": "Timing recorded"}`

**エラー:**
- `401` `Unauthorized`（認証が無い）
- `400` `ValidationError`。`message` は `body must be a JSON object` / `clientRequestId must be a UUID` / `transport must be stream` / `outcome must be one of …` / `responseType must be one of … or null` / `hadNotice must be a boolean` / `<項目名> must be an integer from 0 to 600000 or null` のどれか。受け取った値は `message` に入れない

**ログ行（`/aws/lambda/<chat の関数>`）:**
```json
{"event":"rag_client_timing","schemaVersion":1,"clientRequestId":"0f8fad5b-d9cb-469f-a165-70867728950e","transport":"stream","outcome":"done","responseType":"pages","hadNotice":true,"httpStartMs":3,"acceptedMs":420,"firstAnswerTextMs":2150,"doneMs":6400}
```

- 集計の分け方（設計 §6.5）: 回答（`responseType: pages`）は ①②③ を集計し、② は `hadNotice` で分けて出す。聞き返し・該当なしは件数と ①③ だけ。`done` 以外の `outcome` は件数だけ。
- 「画面に出した時点」は、そのイベントを反映する描画の処理を呼んだ時刻で近似している。
- 注記と生成本文の区別は、RAG の Lambda が `delta` に `kind` を付けるようになってから有効になる。古い Lambda の間は、注記も生成本文として数えられる（`hadNotice` は false、② は注記の時点）。
- 配備の順番: SAM（phase2。RAG とチャットの両 Lambda と、この経路）が先、画面のフラグをオンにするのは後。経路が無いうちに送ると API の 4xx になり、4xx のアラームが鳴る。
- 認証済みの利用者は任意の値を送れる（`clientRequestId` が本人の送信のものかは確かめていない）。値は集計の参考で、認可や課金には使わない。
