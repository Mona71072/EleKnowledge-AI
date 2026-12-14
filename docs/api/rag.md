---
status: production
phase: 2
last-verified: 2026-09-09
related-code: lambda/rag/, frontend/src/app/chat/
---

> **frontmatter の `status: production`:** 2026-09-10 以前から運用中の節を指す。2026-09-11 以降に追加した節は develop マージと SAM デプロイ前 — 各節の「最終検証」行を正とする。

# RAG処理API

## develop 法令チャットの追加仕様

> 最終検証: 2026-10-09 — #155 / #156を含むdevelop `b8070f56`のコードとPRコメントを照合。AWS反映・利用者向けE2Eは未確認。

法令モード（`mode=law`）、法令出典、モード別履歴の追加契約は[法令チャットAPI補足](legal-chat.md)を参照する。この追加は既存devのプレリリース向けであり、本番提供を意味しない。通常モードの既存契約は以下を参照する。

> spec.md §7.2 から切り出し。Phase 2 の RAG クエリエンドポイントを記載する。

**Base URL:** Phase 2 `RagApiUrl` output, e.g. `https://{api-id}.execute-api.{region}.amazonaws.com/{env}`

## POST /rag/query

> 最終検証: 2026-10-09 — `mode` の受理値・省略/null/空文字の正規化・403・409・セッション読取失敗の 500 を app.py と照合（null・空文字の受理はハンドラのモック実行でも確認）。sessionTitle の生成モデル設定説明は 2026-10-04、検索設定の上書きと既定値は 2026-09-25 に実装設定と照合。`filters.modelType` の検索前フィルタの形（`in` 1 個）は 2026-12-04 に app.py と実 KB で照合（未デプロイ）。clientRequestId` は 2026-11-26 に app.py と単体テスト（`tests/unit/test_rag_client_request_id.py`）で照合（develop マージ・SAM デプロイ前）。画面が読み直す間隔・回数・期限（2 秒・30 回・90 秒。履歴の取得と、回答が見つかった後に画面へ出すための読み込み直しは、それぞれ 12 秒まで）は 2026-11-27 に `frontend/src/hooks/useRagStream.ts`・`frontend/src/lib/rag-stream.mjs` と画面のテスト（`frontend/tests/use-rag-stream.test.mjs`・`rag-stream.test.mjs`）で照合。実環境の画面では未確認。別の会話へ移った後の、新しい会話の一覧の確かめ直し（送信から 120 秒まで・5 秒おき）は 2026-12-11 に `frontend/src/lib/new-conversation-watch.mjs`・`frontend/src/hooks/useRagStream.ts` と画面のテスト（`frontend/tests/new-conversation-watch.test.mjs`・`use-rag-stream.test.mjs`）で照合。実環境の画面では未確認

RAGクエリ実行

**Request:**
```json
{
  "sessionId": "session_xxxxx",
  "userId": "user_xxxxx",
  "query": "火災管制運転の動作は？",
  "mode": "normal",
  "clientRequestId": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "filters": { "category": "spec", "modelType": "AXIEZ" }
}
```

- `clientRequestId`（任意。2026-11-26 追加、#255。develop マージ・SAM デプロイ前）: 画面が送信ごとに作る ID（`crypto.randomUUID()`）。形は UUID（じっくり調べるの API の `clientRequestId` と同じ）。
  - 文字列でない値・UUID でない形は **400** `ValidationError`（`clientRequestId must be a UUID`）。省略・`null` は従来どおり受け付ける（古い画面との互換）。
  - サーバーはこの値を、その要求の **assistant の行** に `clientRequestId` として保存する（回答・該当なし・聞き返し・ノウハウだけの回答のすべて。user の行には付けない。送られたままの文字で保存する）。応答の本文には含めない。
  - クライアントが決める値なので、認可や行の特定（キー）には使わない。`userId` は従来どおり JWT から取る。
  - 用途: 回答が画面に届かなかった時、画面は `GET /chat/sessions/{sessionId}/messages` を読み直し、同じ `clientRequestId` を持つ assistant の行がある時だけ「回答が届いた」とみなす。履歴の順序や質問の文面では照合しない（二つの要求の書き込みが交差して「質問 A → 質問 B → A への回答」の順に保存されることがあるため）。画面は同じ質問を自動で送り直さない。
  - 画面が読み直す条件（2 秒待ってから確認し、最大 30 回。始めてから 90 秒を過ぎたら、回数が残っていても次の確認を始めない。確認がすぐ返れば全体でおよそ 60 秒、確認の通信が返らない時でも最長でおよそ 2 分で打ち切る。その間は同じ会話で次の質問を送れない）:
    - 続きの会話（`sessionId` を付けた送信）で、同期の応答が 504（API Gateway の 29 秒の上限）だった時
    - 続きの会話で、ストリーミングが途中で切れた時・質問が届いたか分からない時。受付のイベントまで届いていれば、新しい会話でもその `sessionId` で読み直す
  - 読み直さない場合:
    - 新しい会話（`sessionId` 無し）で、会話の ID が画面に届かなかった時。ID が無いので履歴は引けない。会話の一覧（`GET /chat/sessions`）を一定の間確かめ直し、一覧で確かめるよう案内する
    - 同期の要求が、HTTP の応答を受け取る前に切れた時（504 以外の失敗）。通常のエラーとして表示する
    - 送信の後に利用者が別の会話へ移っていた時。回答は元の会話に保存され、開き直せば読める。新しい会話の最初の質問だった時は、画面が会話の一覧（`GET /chat/sessions`）を、送信から 120 秒まで 5 秒おきに確かめ直し、新しい会話が出たら画面の一覧を新しくする（会話が出た後も、期限までは確かめ直しを続ける。[設計 5.1](../design-2026-11-20-rag-streaming.md)）
  - ストリーミングの経路（`POST /rag/query/stream`）でも同じ項目・同じ検証・同じ保存。
  - 配備の順番: Lambda（同期とストリーミングの両方）が先、画面が後。画面が先だと、古い Lambda は値を保存しないので、読み直しは回答を見つけられず「開き直して確認」の案内になる（要求そのものは失敗しない）。
- `mode`: `normal`（標準 RAG）| `spec`（仕様確認モード。非推奨）| `law`（法令モード）。省略・`null`・空文字（`""`）の場合は `normal` として扱う。実装 [app.py](../../lambda/rag/rag-function/app.py) 参照。
  - 上記の受理値・正規化対象以外の値（数値・真偽値・配列・オブジェクト等を含む）は **400** `ValidationError`（`Unsupported RAG mode`）。
  - `law` は開発環境で機能フラグと法令 KB が設定されているときだけ使える。無効のときは **403** `FeatureUnavailable`（`法令モードは利用できません`）。
  - 既存セッション（`sessionId` 指定）のモードと `mode` が異なるときは **409** `SessionModeMismatch`。セッションはモードをまたいで再利用できない（`ragMode` を持たない旧メッセージは `normal` 扱い）。
  - 既存セッションの確認で、セッションが存在しない・他人のものの場合は **404** `NotFound`（存在有無を漏らさないため区別しない）。DynamoDB の読取に失敗して確認できなかった場合は 404 にせず、下記「500 応答」の一般化した **500** を返す。
- `filters.category`: フロント側の**安定キー**（`drawing` / `spec` / `tech_info` / `incident` / `qsheet` / `std` / `note` 等）。サーバー側 `CATEGORY_MAP` が実 KB の `category` メタデータ値へ変換する。安定キー・KB実値・UI表示ラベルの対応は下表参照。
- **カテゴリ未指定時**: `category` の**許可リスト**（実カテゴリ全10種 = `CATEGORY_MAP` の値 = `ALLOWED_CATEGORY_VALUES`）を**常時適用**する。ユーザー視点では従来どおり「未指定＝全検索」だが、web-crawler（GenU ドキュメント）・quick-start（引用 presign 不能バケット）データソース由来のノイズ文書と `TEST` 文書は category が許可リスト外のため遮断される。カテゴリ指定時も許可リスト外の値は通らない。根拠: [verification-2026-08-26-kb-vqv-metadata.md](../verification-2026-08-26-kb-vqv-metadata.md)（PR #55）。
- `filters.modelType`: UI 機種絞り込み項目（6項目）。サーバー側 `UI_MODEL_FILTERS` が対象機種へ展開し（例 `AXIEZ` → `AXIEZ` / `AXIEZ(KE-WF・KE-HF)` / `駅舎エレ`）、`model_type` に対する **`in`（値のリスト 1 個。要素の完全一致）** で検索前に絞り込む（演算子を上書きしていないスタックの既定の動き。RAG Lambda の SAM デプロイ後に適用され、それまでは値ごとの `listContains` の `orAll`。5 個までという上限に収めるための変更）。KB の `model_type` は list 型 / string 型が混在するが、共有 dev の KB `Y8CYI3385E` では `in` が list 型の要素と string 型の両方に一致し、`listContains` の `orAll` と同じ資料を返した（2026-12-04 実機確認。API の保証ではないので、KB を切り替える時は確かめ直す。合わない KB は `KB_PROFILE_JSON` の `model_type_filter_operator` に `listContains` / `equals` を指定すると値ごとの `orAll` に戻るが、その形は上限を超えるので、通ることと、string 型・list 型の資料が両方返ることを確かめた KB でだけ使う）。旧実装の `stringContains`（部分一致。`AXIEZ` が `AXIEZ-LINKs` にも一致していた）は廃止。機種を指定した場合でも、全機種共通文書（`model_type` が `*` / `general`）は常に検索対象に含める（**展開機種 OR `*` OR `general`**）。機種の欄に部位・道具の名前（`PART_OR_TOOL_MODEL_TYPES`: `レールブラケット` / `ボルトナット・アンカーボルト` / `その他上部作業床` / `LINKs上部作業床` / `治工具`）を含む資料も、機種を指定した場合に共通文書と同じく常に対象に含める（2026-12-03 の暫定処置。PR #259 問い 4。恒久対策は KB メタデータの修正: [直し候補の一覧](../kb-metadata-fix-candidates.md)）。空文字・空配列・キー欠落は実データ 0 件のため空文字句は持たない。加えて取得後に要素完全一致の post-filter と取扱機種スコープ（`HANDLED_MODEL_TYPES`）を安全弁として適用する。根拠: [verification-2026-08-26-kb-vqv-metadata.md](../verification-2026-08-26-kb-vqv-metadata.md) §4/§5.4（PR #55）、[rag-model-filter-mapping-2026-08-26.md](../rag-model-filter-mapping-2026-08-26.md) §1/§4（PR #54）。
- `mode: spec` のとき `category` はサーバー側 `SPEC_CATEGORIES`（`C資料` / `テクニカルインフォメーション` / `据付基準`）で上書きされる。
- **検索方式**: Knowledge Base の `overrideSearchType` は環境変数 `RAG_SEARCH_TYPE`（既定 `HYBRID` / `SEMANTIC` に切替可、不正値は `HYBRID` にフォールバック）で指定し、任意の `KB_PROFILE_JSON.search_type` で上書きできる。再ランキングとクエリ書換えはサーバー設定による任意機能で、既定では無効。HYBRID はベクトル類似に加えキーワード/全文一致を併用し、型式コード・エラーコードのような完全一致寄りの語の取りこぼしを減らす。

### `filters.category` 対応表

| 安定キー (API) | KB 実 `category` 値 | UI 表示ラベル |
|---|---|---|
| `drawing` | 据付場用図 | 据付場用図 |
| `spec` | C資料 | C資料 |
| `tech_info` | テクニカルインフォメーション | TI |
| `incident` | 災害事例集 | 災害事例集 |
| `qsheet` | Qシート | Qシート |
| `std` | 据付基準 | 据付基準 |
| `note` | 据付ノート | 据付ノート |
| `site_agent` | 現場代理人業務マニュアル | 現場代理人業務マニュアル |
| `quality_mgmt` | 品質管理業務マニュアル | 品質管理業務マニュアル |
| `w_doc` | W資料 | （UI 非掲載・業務判断待ち） |

- `site_agent`（30件）/ `quality_mgmt`（7件）は 2026-08-26 実測で実在を確認し、チャット UI に掲載（`UI_CATEGORY_KEYS`）。旧記載「カタログ 0 件のため非掲載」は誤りだった。`site_agent` はうち2件（GM-01-03-A / GM-01-29-A）がテキスト層なしスキャン PDF で KB 未索引のため検索可能実数は **28件**（差し替えは issue #53 で所有側へ依頼済み）。
- `w_doc`（5件）は全件が取扱機種スコープ対象外のため、スコープフィルタ併用時にチップ選択で 0 件になることを実機確認（2026-08-26）。業務判断（W資料機種の HANDLED 追加 or スコープ例外化）が出るまで **UI 非掲載**（`UI_CATEGORY_KEYS` から除外）。API 上は引き続き有効なキーで、`CATEGORY_MAP` / 許可リストには残る（verification-2026-08-26 §5.1）。
- KB 実 `category` にはこのほか `TEST`（ゴミ・1件）が存在するが、許可リスト外のため常時遮断される。

**Response:**
```json
{
  "sessionId": "session_xxxxx",
  "sessionTitle": "火災管制運転について",
  "userMessageId": "msg_user_xxxxx",
  "aiMessageId": "msg_ai_xxxxx",
  "responseType": "pages",
  "clarifyQuestions": [],
  "pageCandidates": [
    {
      "documentName": "C-18-....pdf",
      "category": "C資料",
      "modelType": "AXIEZ",
      "pageNumber": 42,
      "sourceUri": "s3://<bucket>/docs/C-18-....pdf",
      "relevance": 0.81,
      "snippet": "..."
    }
  ],
  "content": "（短い整理。clarify/not_found では定型文）",
  "sourceDocuments": [
    {
      "documentName": "配線マニュアルv2.pdf",
      "sourceUri": "s3://<bucket>/docs/配線マニュアルv2.pdf",
      "category": "C資料",
      "modelType": "AXIEZ",
      "pageNumber": 42,
      "hasImage": true,
      "relevance": 0.95
    }
  ],
  "priorityExpanded": false
}
```

- `responseType`: `clarify`（検索せず聞き返し）/ `pages`（候補あり）/ `not_found`（弱い検索で作文停止）。実装理由は [impl-log-2026-07-29-clarify-and-page.md](../impl-log-2026-07-29-clarify-and-page.md)。
- `pageCandidates`: UI 上部用。`pageNumber` は KB メタにあるときだけ付与（無ければキー省略＝ページ不明）。`not_found` 時は最大2件の参考候補に `lowConfidence: true` を付ける（作文はしない）。
- `clarifyQuestions`: `clarify` 時の追加質問リスト。
- `sessionTitle`: **セッション最初のやりとりのみ**付く履歴一覧用の見出し。応答 JSON では質問文を切り詰めたフォールバックを返す。DynamoDB の `sessionTitle` は初回の put では書かない。
  - 見出し生成は回答返却後の非同期 Lambda タスクで行う。Bedrock の接続・本文読取は、通常回答・聞き返し・該当なしの応答時間に入れない。生成後は、同一 `userId` で `sessionTitle` がまだ無い最初の user メッセージだけを更新する。
  - 初回 put にフォールバックを書いておくと、`attribute_not_exists(sessionTitle)` が外れ、LLM 見出しが保存されない。一覧は質問の先頭 50 文字のままになる。
  - モデルは `SESSION_TITLE_MODEL_ID`（未設定時は `BEDROCK_MODEL_ID`）。生成リクエストはモデルの capability profile に従い、sampling / thinking / effort のうち対応する設定だけを送る。
  - `SESSION_TITLE_LLM=false` や非同期起動の失敗のあいだ、一覧は優先順 2（最初のユーザー質問。フォールバックと同じ切り詰め）になる。Bedrock 例外・空応答のときは、非同期タスクがフォールバック文字列を `sessionTitle` として書く。見出し生成の失敗で回答は落とさない。
  - **SECURITY:** 質問文は `<question>` タグで囲み、システムプロンプトで資料扱いを明示する。タスクは同一LambdaのIAM権限でのみ起動される。
  - 現行チャット UI はこのフィールドを直接使わず、一覧 API を再取得して表示する。

### 質問からの機種の読み取りと、いまの前提・探した範囲（#251）

> 最終検証: 2026-11-24 — #251 の `abfa93e6` のコード（`app.py`・`question_model.py`・`response_assumptions.py`）と単体テストを照合。`itai` 環境で試行中の実装を `develop` へ移したもので、`develop` へのマージと dev・本番への SAM デプロイは前。

**質問からの機種の読み取り**

- 要求の `filters.modelType` が無く（未選択）、質問の文言に **1 機種の呼び名だけ** があるとき、その機種を画面で選んだのと同じ絞り込みに使う。2 機種以上が出てくるとき・1 つも無いときは絞り込まない。法令モード（`mode: law`）は対象外。
- 読み取りは決定的で、AI を使わない。呼び名の正本は語彙ファイルの `question_aliases`。長い呼び名を先に当て（「アクシーズリンクス」の中の「アクシーズ」で AXIEZ にしない）、前後が同じ種類の文字なら単語の一部とみなして当てない（「リンクスイッチ」の「リンクス」は当てない）。
- 読み取ったときは、応答の `modelFromQuestion` に機種キー（例 `"AXIEZ-LINKs"`）が入る。読み取らなかったときは `null`。
- 読み取ったときは、回答の冒頭に注記「※質問の文言から機種を {機種} と判断して絞り込みました（画面の「機種」で変更できます）。」が付く。
- 決定: 先輩チャットは 2026-11-12、通常モードは 2026-11-13 の itai 決定。通常モードへ広げることは #251 で mona に確認中。

**Request に足す項目**

- `omitNotices`（真偽値、省略時 `false`）: `true` のとき、回答の冒頭の注記文（機種の読み取り・機種未指定）を `content` に足さない。注記の種類は下の `assumptions.notes` で伝わる。真偽値以外は **400** `ValidationError`（`omitNotices must be a boolean`）。先輩チャット（`includeKnowhow: true`）では無視する。

**Response に足す項目**（`assumptions`・`notFound` は通常のチャットの応答だけで、先輩チャットの応答には付けない。`modelFromQuestion` は先輩チャット（`includeKnowhow: true`）でも従来どおり返る）

```json
{
  "modelFromQuestion": "AXIEZ-LINKs",
  "assumptions": {
    "model": { "value": "AXIEZ-LINKs", "source": "question" },
    "categories": ["std"],
    "notes": ["model_from_question"]
  },
  "notFound": {
    "searched": { "requested": 20, "returned": 12, "afterFilter": 0 },
    "reason": "filtered_out"
  }
}
```

- `assumptions`: いまの前提。`pages`・`clarify`・`not_found` のどの応答にも付く。質問文・検索語・資料名・回答の本文は入れない。
  - `model.value`: 絞り込みに使った機種。無ければ `null`。
  - `model.source`: `selected`（画面で選んだ）／`question`（質問から読み取った）／`none`（機種で絞り込んでいない。法令モードを含む）。
  - `categories`: 絞り込みに使った資料の種類の安定キーの配列（`mode: spec` の上書きの後）。知らないキーは除く。無ければ空の配列。表示名への変換は画面が行う。
  - `notes`: 回答の冒頭に足す注記の種類。`model_from_question`（上の注記）と `model_unspecified`（「※機種未指定のため、一般資料・取扱機種スコープ内の候補を含みます。…」。`pages` で、機種の絞り込みが無く、候補頁があるときだけ）。`omitNotices` の有無にかかわらず同じ値になる。
- `notFound`: 探した範囲。`responseType` が `not_found` のときだけ付く。
  - `searched`: 検索の記録（`retrievalTrace.searchAttempts`）と同じ数。`requested`（求めた件数）・`returned`（検索が返した件数）・`afterFilter`（取得後の絞り込みの後の件数）。略語展開で 2 回検索したときは合計。記録が無い数は `null`。
  - `reason`: `no_results`（検索が 1 件も返さなかった。KB 側の絞り込みで 0 件になった場合も含み、区別できない）／`filtered_out`（返ったが、取扱機種スコープ・機種の照合で全部外れた）／`weak`（候補は残ったが、スコアが基準未満で根拠にできなかった）。
- 会話の履歴（DynamoDB の回答の行）にも `assumptions` を残す。`omitNotices` で本文に注記が無い回答でも、後から前提が分かるようにするため。

**画面との関係:** `develop` の画面は、まだ `omitNotices` を送らず、`assumptions`・`notFound` も読まない（注記文は従来どおり本文で届く）。「いまの前提」の欄に出す画面は `itai` ブランチにあり、`develop` へは別の PR で入れる。

### 生成モデルのリクエスト設定

> 最終検証: 2026-10-01 — モデル能力プロファイル、InvokeModel / Converse 分岐、画像ブロック変換を照合

本文生成・見出し生成・検索語書き換えは共通の `invoke_generation` を通し、`model_profile.py` の `api` に従って InvokeModel または Converse を選ぶ。既存の Anthropic モデルは InvokeModel の Anthropic 形式本文を維持する。Luna（`global.openai.gpt-6-luna`）は Converse を使い、Anthropic の text / base64 image ブロックを Converse の text / image bytes へ変換する。能力プロファイルが画像をサポートしないときは画像を除外し、本文を含めない構造化イベントだけを出力する。

Anthropic モデルでは能力表に従い、対応しない sampling / thinking / effort 設定を本文へ含めない。Luna の reasoning effort はモデルカードに値の範囲は記載されているが、Converse で使うモデル固有フィールド名は確認できないため追加リクエストフィールドを送らず、モデル既定値を使う。能力表に `api: "invoke" | "converse"` を指定でき、`MODEL_PROFILE_JSON` でも上書きできる。未知の `api` 値はログを出して `invoke` にフォールバックする。モデル設定手順は [運用ランブック §7](../ops-runbook.md#7-生成モデルと推論プロファイル) を参照。

- カテゴリ未指定時の**本命優先 2 段階 retrieve は 2026-08-26 に一時停止**（少数カテゴリが全検索でヒットしない副作用のため。mona 了承済み）。現在は未指定時も常に単一の retrieve（対象は実カテゴリ10種の許可リスト内）。後継方式の検討は [issue #61](https://github.com/yukiworkspace/EleKnowledge-AI/issues/61)。ユーザーが category を選んでいる場合はそれを尊重（従来どおり）。
- 直前アシスタントが聞き返しのとき、追記ターンの検索クエリは**直前のユーザー質問と結合**する（保存・表示する `query` は利用者の今回入力のまま）。
- `priorityExpanded`: 本命→全資料へ拡大したとき `true` だった診断用フィールド（チャット UI では未表示）。優先 retrieve 停止中は**常に `false`**（API 互換のためフィールドは残置）。
- `mode`: API 上は `normal` \| `spec` \| `law` を受け付ける（詳細は上記 Request の `mode`）。通常チャット UI は `normal`、法令チャット UI は `law` を送る。`spec` は **非推奨**で、サーバ側で `normal` に正規化し、カテゴリ未指定時は本命（`spec`/`tech_info`/`std`）を強制する。`law` は `filters` を無視する。
- `sourceUri` の形式は環境変数 `CITATION_URI_MODE`（SAM パラメータ `CitationUriMode`）で切り替える（デプロイ順を壊さないための段階移行スイッチ）。
  - `s3`（移行完了後の姿。上の例）: **`s3://` URI**。プリサイン HTTPS URL は応答にも DynamoDB にも含めない。フロントは `documentHref()` で中継ページ `/doc?uri=...` へのリンクに変換し、クリック時に `GET /rag/document` で実 URL を都度発行する。
  - `presigned`（既定・移行互換）: 従来どおり**プリサイン HTTPS URL**（TTL は `PresignedUrlExpiresIn`、既定 300 秒）。受付（`GET /rag/document` と `/doc`）だけを先に本番反映しても、デプロイ済みフロントを壊さないためのモード。受付の実機確認とフロント反映（Amplify）の完了後に `s3` へ切り替える。
- 旧データ（プリサイン URL が保存済みの履歴。期限切れで AccessDenied になっていたもの）もフロント側で `s3://` に逆変換して同じ導線に乗せる（過去履歴の引用が復活し、DynamoDB に残る発行済み URL が流出しても認証必須の導線に置き換わる）。S3 と判定できない https URL のみ素通し。
- `sourceDocuments[].category` / `modelType` は実 KB メタデータ由来、`hasImage` は当該チャンクに IMAGE が含まれるか。

---

## POST /rag/query/stream

> 最終検証: 2026-11-25 — 使える人（403 `StreamingNotAllowed`）と「呼び出し側の決まり」（404 の区別を含む）を、#250 の `2ffdf9e5` のコード・単体テストと照合。それ以外は 2026-11-20 に `itai` 環境（`rag-stream-itai`、`194f7cb3`）で、単体テスト・同じ質問 30 問の実測・画面から確認した内容のまま。共有 dev には 2026-11-24 に `28b449d7` を SAM 配備済み（`rag-stream-dev`、`RAG_STREAMING_AUDIENCE=admin`。配備後の状態は AWS で確認、画面からの確認は前）。`develop` へのマージ・画面の配信・本番への配備は前。設計は [design-2026-11-20-rag-streaming.md](../design-2026-11-20-rag-streaming.md)。

`POST /rag/query` と同じ処理を行い、回答を届いた順に返す。スタックのパラメータ `RagStreamingEnabled` が `true` のときだけ存在する（既定は `false`）。

**使える人:** スタックのパラメータ `RagStreamingAudience` で決まる。`admin`（既定）は Cognito の管理者グループだけ、`all` は全員。対象の外の利用者には、検索・生成・保存の前に **403** を返す（下の JSON）。`code` が `StreamingNotAllowed` のときは何も処理されていないので、呼び出し側は同じ質問を `POST /rag/query` へ送ってよい。画面は `NEXT_PUBLIC_RAG_STREAMING`（`admin`／`on`）で同じ対象に合わせ、対象の外の利用者ではこの経路を呼ばない。

```json
{ "error": "Forbidden", "code": "StreamingNotAllowed", "message": "Streaming is not available for this user" }
```

**対象のモード:** 通常モードだけ。`mode: law`（法令モード）と `includeKnowhow: true`（先輩チャット）は **400** `ValidationError`（`Streaming supports the normal mode only`）。ただし `mode: law` は、法令機能が無効な設定では、この判定より先に `POST /rag/query` と同じ **403** `FeatureUnavailable` が返る（400 になるのは法令機能が有効な設定のとき。#251 の `abfa93e6` で mona が合成リクエストで両方を確認）。これらは `POST /rag/query` を使う。

**Request:** `POST /rag/query` と同じ（`sessionId`・`query`・`mode`・`filters`）。メソッドは POST だけ。

**Response（200）:** `Content-Type: text/event-stream`。1 つのイベントは `event: 名前` と `data: JSON` の 2 行と空行。

| 順 | event | data | 出る時 |
|---|---|---|---|
| 1 | `stage` | `{ "key": "accepted", "sessionId" }` | 入力の検査と所有者の確認の直後 |
| 2 | `context` | `{ "modelFromQuestion" }` | 同上。質問から読み取った機種キー。読み取らなかったときは `null`（#251 より前は常に `null`） |
| 3 | `stage` | `{ "key": "search", "state": "start" }` → `{ "key": "search", "state": "done", "count" }` | 検索の前後。`count` は生成に渡す資料の件数（見つからないときは 0） |
| 4 | `sources` | `{ "pageCandidates", "sourceDocuments", "citations", "assumptions" }` | 生成の前。回答（`responseType: pages`）のときだけ。`assumptions` は `POST /rag/query` の応答と同じ形（#251 から） |
| 5 | `stage` | `{ "key": "answer", "state": "start" }` | 生成の開始 |
| 6 | `delta` | `{ "text" }` | 回答本文の続き。何回も届く |
| 7 | `done` | `POST /rag/query` の 200 の本文と同じ JSON | 保存の後 |
| — | `error` | `POST /rag/query` の 500 の本文と同じ JSON | 始まった後に失敗した時。`done` の代わり |

- 回答の冒頭の注記（機種未指定のときの 1 文など）は、最初の `delta` で届く。
- `delta` の `text` を順につないだものは、`done` の `content` と一致する。
- 聞き返し（`clarify`）と見つからない（`not_found`）は `delta` を送らない。
- 送るものが無い間は、10 秒おきに空のコメント行（`: ping`）を送る。イベントではない。
- 入力の誤り・認証の失敗・所有者の不一致は、ストリームを始めずに `POST /rag/query` と同じ 400・401・403・404・409 を返す。
- 始まった後の失敗は、ステータスが 200 のまま `error` が届く。`done` も `error` も届かずに終わったら、通信が途切れている。

**呼び出し側の決まり**

- 同じ質問を自動で `POST /rag/query` へ送り直してよいのは、**処理されていないと応答で分かったときだけ**。経路が無い（API Gateway の 403 `Missing Authentication Token`、または Lambda の返事ではない 404）ときと、対象の外（403 `StreamingNotAllowed`）のとき。
  - Lambda が返す 404（本文に `error` がある。会話が存在しない・他人のものの `NotFound`「Session not found」）は、経路が無い 404 ではない。要求が届いた上での返事なので送り直さず、エラーとして扱う。
- それ以外は送り直さない。200 が返った後はもちろん、**応答が返る前に通信が切れたときも送り直さない**（要求がサーバーに届いていることがあり、サーバーは最後まで走って回答を保存するので、2 回保存される）。会話の ID が分かっていれば、`GET /chat/sessions/{sessionId}/messages` で保存済みの回答を読む。
- 読み取りを途中でやめても、サーバーの処理は止まらない。回答は保存される。
- `userId` は ID トークンから決まる。要求の本文の `userId` は使わない（`POST /rag/query` と同じ）。

**#251 で足した項目（2026-11-24 に `abfa93e6` のコードと照合）:** 要求の `omitNotices`、`context` の `modelFromQuestion` の値、`sources` の `assumptions` は、#251 で `develop` に入る。形は上の「質問からの機種の読み取りと、いまの前提・探した範囲」と同じ。`omitNotices` が `true` のときは、最初の `delta` に注記文が入らない。#251 のマージ前（#250 まで）の実装には、これらの項目が無い。

**ログ:** `rag_request` の 1 行に `streamed: true`・`firstEventMs`・`firstDeltaMs` が付く（`route` は `/rag/query/stream`）。本文と `delta` の中身は出さない。

## GET /rag/document

> 最終検証: 2026-09-25 — document_open の記録条件・失敗時の継続を #111 実装と照合（未デプロイ。#111 のマージ・デプロイ後に有効）

引用文書の実体を開くための**短命プリサイン URL を都度発行する**エンドポイント。チャット応答の `sourceUri`（`s3://` URI）を、開く瞬間にだけ有効な HTTPS URL に解決する。呼び出し元は中継ページ `/doc`（`frontend/src/lib/documents.ts` の `resolveDocumentUrl`）。

**認証:** Cognito Authorizer 必須（未ログインは API Gateway / ハンドラで 401）。これにより引用リンクを共有されても、開けるのは登録ユーザーのみ。未ログイン時はフロントの `/doc` が `next` 付きでログイン画面へ誘導し、ログイン後に復帰する（戻り先は `safeNextPath()` で正規化・origin 検証するオープンリダイレクト対策済み。`frontend/src/lib/safe-next-path.mjs`）。

**Request:**

```text
GET /rag/document?uri=s3%3A%2F%2F<bucket>%2Fdocs%2F....pdf&s=<sessionId>&m=<messageId>
Authorization: Bearer <IdToken>
```

- `s`（sessionId）と `m`（messageId）は任意。**どの回答の引用から開いたか**を記録するためで、フロントの `/doc?uri=…&s=&m=` が引き継ぐ。両IDがあり、所有者確認後に同一セッションの assistant 行を更新できた場合に `documentOpens` を加算し `lastOpenedAt` を記録し、CloudWatch に `document_open` の構造化行（文書名のみ）を出す（到達ファネル「資料を開いた」。設計 [design-2026-09-10-dashboard-v2.md](../design-2026-09-10-dashboard-v2.md) §4.3 I3）。記録更新に失敗しても文書 URL の発行は継続します。ID が無くても文書は開けます。

**Response (200):**

```json
{
  "url": "https://<bucket>.s3.<region>.amazonaws.com/docs/....pdf?X-Amz-Signature=...",
  "expiresIn": 300
}
```

- `Cache-Control: no-store` を付与（プリサイン URL をキャッシュに残さない）
- TTL は `PresignedUrlExpiresIn`（テンプレート既定 **300 秒**）。経緯は [decisions-2026-08-26-presigned-url-ttl.md](../decisions-2026-08-26-presigned-url-ttl.md)

**エラー:**

| status | error | 条件 |
|---|---|---|
| 400 | `InvalidDocumentUri` | `s3://` でない / bucket・key 欠落 / キーに `..` を含む / 許可外バケット（KB データソースの prefix 配下と documents バケット以外）。**存在するバケット名を外部に教えないため、これらは区別せず 400 に丸める** |
| 401 | `Unauthorized` | 未認証 |
| 403 | （API Gateway / WAF の本文） | 許可された IP の外など。**Lambda は 403 を返さない**（Lambda より前の WAF の IP 許可・API のリソースポリシーから返る）。ログインし直しても直らないので、フロントの `/doc` はログイン画面へ送らず、「この資料を開くことが許可されませんでした。社内のネットワークから接続しているかを確かめてください。…」と表示する |
| 502 | `PresignFailed` | S3 プリサイン発行の失敗 |

> 最終検証: 2026-12-03 — 403 の行だけ。Lambda が 403 を返さないことを `handle_document_request`（app.py）で、フロントの扱いを `frontend/src/lib/documents.ts` と単体テストで確認。WAF・API Gateway が返す 403 の実際の本文は未実測

**期限切れプリサイン URL の想定挙動（設計）:**

- 正規導線では期限切れに遭遇しない設計（保存・共有されるのは `/doc` リンクのみ。URL は開く瞬間に発行し、その場で使い捨てる）
- それでも発行済み URL に期限後アクセスした場合（タブのリロード・ブラウザ履歴・コピーされた URL）、リクエストはブラウザ → S3 に直行しアプリは経路上に存在しないため、**S3 が素の 403 XML（`AccessDenied` / `Request has expired`）を返すのが想定動作**。アプリ側でのエラーページ表示や再発行リダイレクトは構造的に不可能
- **復旧導線はチャットの引用リンクを再クリック**（都度発行で新しい URL が出る）
- 既知エッジ: ブラウザ PDF ビューアはレンジリクエストで逐次読み込むため、大きい PDF を 5 分超閲覧すると未読ページの取得が失敗しうる（表示済みページは影響なし。復旧は同上）

---

## 500 応答の形と構造化ログ（2026-09-11）

> 最終検証: 2026-10-10 — 全 RAG ログ行の共通項目（schemaVersion・requestId・route・statusCode・latencyMs・ragLogicVersion）と errorFingerprint を telemetry.py・app.py・単体テストと照合（未デプロイ。マージ・SAM デプロイ後に有効）。500 経路の挙動は 2026-10-09 に app.py と照合。アクセスログ形式は 2026-09-25 に #111 / #134 / #133 / #139 と照合

`POST /rag/query` の 500 は AWS のエラーメッセージを返さず、一般化した本文と API Gateway のリクエスト ID だけを返す。

既存セッションの所有者確認・モード確認・履歴取得で DynamoDB の読取に失敗した場合も、この 500 になる（`rag_error` の `stage` は `history`）。以前は「確認できなかった」ことを 404（`NotFound`）として返したり、履歴取得の失敗を空履歴として回答生成を続けたりしていたが、いずれも行わない。404 は、セッションが存在しない・他人のものと確認できたときだけ返す。

```json
{ "error": "InternalServerError", "message": "処理に失敗しました。時間をおいて再度お試しください。", "requestId": "<requestId>" }
```

### 生成の時間切れは 503 `GenerationTimeout`（やり直さない）

> 最終検証: 2026-12-03 — 生成の時間切れの 503・既定の期限なし・やり直しの回数を app.py・telemetry.py・単体テスト（tests/unit/test_rag_generation_timeout.py）と照合（未デプロイ。マージ・SAM デプロイ後に有効。実環境での発生は未確認）

同期の回答（通常・法令・先輩チャット）の生成が、読み取りの時間切れ（`BEDROCK_READ_TIMEOUT`、既定 25 秒）や Bedrock の `ModelTimeoutException` になった時は、同じ生成をやり直さず **503** を返す。回答は保存しない。`rag_error` は `statusCode=503`・`stage=generate` で出る。

```json
{ "error": "GenerationTimeout", "message": "回答の作成に時間がかかりすぎたため、中断しました。少し待ってから、もう一度お試しください。", "requestId": "<requestId>" }
```

- **既定は生成の期限なし。** 読み取りの期限は、検索などに時間を使っても短くしない。生成が返れば、受付から 29 秒を過ぎていても成功として保存する（利用者には API Gateway の 504 が返る。保存された回答は、会話を開き直すと読める）。
- 29 秒を過ぎてから時間切れになった時は、利用者には先に 504 が返っており、回答は保存されない。
- SAM のパラメータ `GenerationDeadlineSeconds`（環境変数 `GENERATION_DEADLINE_SECONDS`。0 か 3.5〜28.5、既定 0）を指定した時だけ、読み取りの期限を、受付からその秒数までの残りに合わせて短くする（生成が終わる時刻や 503 が届く時刻の保証ではない）。
- スロットリング・一時的な 5xx・接続の失敗は、最初を含め 5 回までやり直す（期限を指定した時は、待った後の残りが `GENERATION_RETRY_MIN_REMAINING_SECONDS`、既定 10 秒以上ある時だけ）。
- 503 には、ノウハウ検索の準備ができていない時の `KnowledgeUnavailable` もある。呼び出し側は `error` の名前で見分ける。

CloudWatch Logs には 1 リクエスト 1 行の構造化行が出る（本文・質問文は含まない）。API Gateway のアクセスログも本契約の対象とし、`path` は含めず `resourcePath` を記録する。送信元 IP・User-Agent・利用者 ID（sub）は記録しない。

全行の共通項目: `schemaVersion`（現在 `1`）, `event`, `requestId`（API Gateway のリクエスト ID。アクセスログの `requestId` と同じ値）, `route`（API Gateway の `resourcePath`。パス値は含まない）, `statusCode`（HTTP 応答が決まる前の行は `null`）, `latencyMs`（リクエスト開始からその行を出すまでの経過ミリ秒）, `ragLogicVersion`（SAMの必須パラメータ`RagLogicVersion`から環境変数`RAG_LOGIC_VERSION`へ渡す、検証済みソースのGit SHA）。旧配信や環境変数未設定時の互換フォールバックだけを`unknown`とする。

> 最終検証: 2026-10-14 — `RagLogicVersion`のSAM配線・必須指定・Git SHA形式をテンプレートと単体テストで照合。AWS未反映。 `rag_request` の `clientRequestId`・`firstAnswerDeltaMs` は 2026-11-26 に `telemetry.py` と単体テストで照合（develop マージ・SAM デプロイ前）。

`errorFingerprint` は `rag_error` に付く。段階（`stage`）・例外の型（`exceptionClass`）・エラーコードを `|` で連結した文字列の SHA-256 の先頭 16 文字。鍵は使わず、例外の文面・ID・本文は入力に含めないため、同一原因なら文面が違っても同じ値になる。

| event | 主な項目（共通項目に加えて） | 用途 |
|---|---|---|
| `rag_request` | `statusCode`, `responseType`, `pageCandidates`, `sourceDocuments`, `priorityExpanded`, `clientRequestId`（2026-11-26 追加。要求の値が UUID の形の時だけ。それ以外・省略は `null`。画面の計測 `rag_client_timing`（[chat.md](chat.md) の `POST /chat/client-timing`）と突き合わせる）。ストリーミング（`POST /rag/query/stream`。`itai` 環境のみ、develop マージ前）の行には `streamed`（`true`）, `firstEventMs`, `firstDeltaMs`（種別を問わない最初の `delta` まで）, `firstAnswerDeltaMs`（2026-11-26 追加。注記を除いた最初の生成本文の `delta` まで。聞き返し・該当なしは `null`）。`pageCandidates` / `sourceDocuments` は件数。非同期の見出し生成（内部タスク）は HTTP リクエストではないため出さない | アクセスログの `requestId` と結合（保存クエリ `request-by-id`） |
| `stream_emit_failed` | `name`（イベントの名前）, `errorType`（例外の種類）。共通項目は付かない | ストリーミングの途中経過を 1 件組み立てられなかった（回答は続ける）。`itai` 環境のみ、develop マージ前 |
| `rag_error` | `statusCode`（500。生成の時間切れは 503）, `stage`（retrieve / generate / save / history / `unknown`）, `errorCode`, `exceptionClass`, `errorFingerprint` | 500 の段階と原因。同一原因の集約は `errorFingerprint` で行う |
| `document_open` | `statusCode`（200）, `documentName` | 資料到達の追跡 |
| `reformulation` | `statusCode` は `null`（共通項目のみ） | 直前の回答に言い換えの印（`reformulatedAt`）を付けた |
| `law_reference_coverage` | `statusCode` は `null`。件数（選択・参照・全文・部分・省略）、参照文字数、理由別件数 | 法令の参照本文の取得範囲。本文は出さない |
