---
status: development
last-verified: 2026-10-09
related-code: lambda/rag/rag-function/app.py, lambda/rag/rag-function/stream_app.py, lambda/chat/chat-management/app.py, frontend/src/app/chat/page.tsx, frontend/src/lib/rag-stream.mjs, frontend/src/app/admin/failures/page.tsx, infrastructure/sam/phase2-template.yaml
---

# 法令チャット API補足（developプレリリース）

**目的:** developにマージされた法令チャットの入出力・履歴分離を、現行コードに合わせて定義する。

**範囲:** [RAG API](rag.md)と[チャット管理API](chat.md)の法令モード追加分。照合元はdevelop `b8070f56`（#155 / #156を含む）。実AWS反映・実画面確認の結果は[プレリリース確認記録](../verification-2026-10-09-legal-chat-prerelease.md)で管理し、本書のコード照合をデプロイ済みの証拠にしない。対象法令・利用者・費用条件は[対象一覧](../features/development/legal-rag-target-laws.md)を正とする。

## POST /rag/query

> 最終検証: 2026-10-14 — develop `20871803`（#172）のmode正規化・セッション読取失敗の500をコードと照合。AWSへの反映・実操作はこの照合の対象外。

URLとCognito認証は既存RAG APIを使用する。userIdは検証済みJWTのsubから取得し、本文のuserIdは認可に使わない。

```json
{
  "sessionId": null,
  "query": "労働安全衛生規則第518条の規定を確認したい",
  "mode": "law",
  "filters": {}
}
```

| 項目 | 実装契約 |
| --- | --- |
| 本文 | JSON object。JSON不正・配列・スカラー等は400 `ValidationError` |
| `query` | 必須、空白だけでない文字列、最大2000文字 |
| `sessionId` | 新規は省略またはnull。指定するなら空でない文字列、最大128文字。所有する既存lawセッションだけを再利用できる |
| `mode` | `law`を指定。省略・null・空文字は`normal`。`spec`は従来互換で`normal`へ正規化。未知値・非文字列は400 `ValidationError` |
| `filters` | 省略・nullは空object。非objectは400。既存category / modelTypeの型を検証した後、lawでは空に正規化し検索に使わない |
| 法令ID・分野の指定 | 専用フィルターは未実装。`filters.lawId` / `filters.legalTopics`を有効な絞り込みとして案内しない。法令名や条番号はqueryに書く |
| 基準日 | `asOfDate`による版選択は未実装。2026-10-01基準の収録スナップショットを検索し、過去時点の適用を保証しない |

法令APIは`ENVIRONMENT=dev`かつ`LAW_RAG_ENABLED=true`かつ`LAW_KNOWLEDGE_BASE_ID`ありの場合だけ許可し、条件不成立は403 `FeatureUnavailable`（「法令モードは利用できません」）。法令専用Managed KBへ`managedSearchConfiguration`で検索し、`source_type=law` / `status=current` / `document_granularity=provision_unit`を要求する。取得後も新形式の条文本文を検証し、通常KBへフォールバックしない。

既存セッションが存在しない・所有しない場合は404 `NotFound`。所有するセッションでも保存modeが異なる場合は409 `SessionModeMismatch`。所有者・モード・履歴の読取りに失敗して確認できない場合は、404や空履歴にせず一般化した500を返す（#172）。法令・通常の履歴を生成コンテキストへ混ぜない。

全文補完はdev限定の実験であり、有効かどうかはphase2の設定次第。#177反映後は法令ゲートが有効で、`LawDataBucketName`が指定されている場合に有効になる。顧客管理KMSキーを使う場合だけ`LawDataBucketKmsKeyArn`を指定する。#177のマージだけではAWSの設定は変わらず、反映結果は[確認記録](../verification-2026-10-09-legal-chat-prerelease.md)へ別途記録する。

## 応答と法令出典

共通のsession / message ID、`responseType`、`content`、`sourceDocuments`等は既存形式を使う。次は法令出典1件の形を示す例で、特定の回答・検索スコアを保証するものではない。

```json
{
  "documentName": "昭和四十七年労働省令第三十二号 第518条",
  "title": "労働安全衛生規則",
  "sourceUri": "https://laws.e-gov.go.jp/law/347M50002000032",
  "category": "法令",
  "modelType": "",
  "relevance": 0.8,
  "lawCitation": {
    "lawId": "347M50002000032",
    "lawTitle": "労働安全衛生規則",
    "lawNumber": "昭和四十七年労働省令第三十二号",
    "effectiveDate": "YYYY-MM-DD",
    "provisionType": "main",
    "provisionReference": "第518条",
    "sourceUrl": "https://laws.e-gov.go.jp/law/347M50002000032"
  },
  "referenceCoverage": "full",
  "referenceCoverageReason": "complete"
}
```

- `sourceUri`と`lawCitation.sourceUrl`はe-GovのHTTPS URL。通常資料の内部S3 URI・`/doc`・署名付きPDF URLと区別する。実際の施行版URL・条文アンカーはmetadataの値を返し、`effectiveDate`は実際の施行日を返す。
- `provisionReference`は特定できる場合だけ付く。範囲指定や附則等で直接リンクを保証できない場合は法令全体へのリンクを使い、推定アンカーを作らない。
- `referenceCoverage` / `referenceCoverageReason`は参照補完処理の結果がある場合だけ付く。`full` / `partial`は取得した参照本文の範囲であり、法令全体の網羅や法的正確性の認定ではない。reasonは診断値として扱う。
- UIは法令名・法令番号・特定できた条文・施行日・e-Govリンクを表示する。加工事実と主体（Ele-Knowledge）の表示は設計書 §8.2を参照する。
- チャット画面の参考資料の行（`SourceDocumentList`）は、`referenceCoverage` が `full` なら「全文を参照」、`partial` なら「一部を参照」と施行日の横に出し、一部のときは e-Gov で全文を確かめるよう補足（title）を添える。値が無い・それ以外の値・法令でない資料には何も出さず、`referenceCoverageReason` は画面に出さない。ストリームの `sources`・同期の応答・履歴は同じ `sourceDocuments` から同じ行を描く（2026-12-03。`frontend/tests/law-source-coverage.test.mjs` で照合。実画面は未確認）。
- 施行日前後の版選択、対象外質問の案内、適用判断の品質はコード照合だけで確認済みにせず、受入確認で検証する。

### API の引用による出典（既定オフ）

> 最終検証: 2026-12-01 — 単体テスト（tests/unit/test_law_api_citations.py）と、検索トレースの保存経路のコード照合（app.py `_trace_reference_text`・retrieval_trace.py `model_input_text`）で確認。実モデル・配備・実画面は未確認。

- RAG 関数の `LAW_GENERATION_CITATIONS=on` のときだけ、法令モードの回答の `content` に「（法令名 条文）」の出典表記が付き、応答に `references`（`documentName`・`sourceUri`（e-Gov URL）・`citedCount`。`pageNumber` は無い）が付く。chatlogs にも同じ値を保存する。`sourceDocuments` は変わらない。
- 引用された原文（cited_text）は応答・保存・ログに入れない。検索トレース（`retrievalTrace.candidates[].text`）は、この変更の前から、モデルに渡した参照本文の先頭 1,200 字を保存している（この変更では変えていない）。
- オフ、または新しい経路が失敗して従来の経路でやり直したときは `references` が付かない。設計は[法令RAG設計 §8.8](../features/development/legal-rag-design.md#88-条文の出典を-api-の引用で付ける既定オフ)を参照する。

## POST /rag/query/stream（法令モード）

> 最終検証: 2026-12-09 — 「進み具合の文言（画面）」の行だけを、`frontend/src/lib/rag-stream.mjs`（`streamStatusLabel`・`markSearchSlow`・`reduceStreamEvent` の `search done`）と単体テスト（`frontend/tests/rag-stream.test.mjs`・`frontend/tests/use-rag-stream.test.mjs`）で照合。実画面では未確認。ほかの行は 2026-12-03 の照合のまま: `feature/法令チャットのストリーミング`（#250 の `979a2d32` の上）のコードと単体テスト（`tests/unit/test_rag_stream.py`・`frontend/tests/rag-stream.test.mjs`）で照合。AWS への配備・実モデル・実画面での確認はしていない。設計は `docs/design-2026-11-20-rag-streaming.md` の 10 章（案。共同確認の PR #276 で足す。設計書そのものは #245 で入る）。

回答を届いた順に返す経路（通常モードと共通。イベントの形・呼び出し側の決まりは、#245 で [RAG API](rag.md) に足す `POST /rag/query/stream` の節が正本）を、法令モード（`mode: law`）でも使えるようにしたもの。**既定はオフ**で、オフの間は法令の質問を今までどおり `POST /rag/query` で返す。ここには法令で違う点だけを書く。

**対象の設定**

| 側 | 設定 | 値 | 既定 |
| --- | --- | --- | --- |
| サーバー | phase2 のパラメータ `RagStreamingLawAudience`（関数 `rag-stream` の環境変数 `RAG_STREAMING_LAW_AUDIENCE`） | `off`（誰も使えない）・`admin`（Cognito の管理者グループだけ）・`all`（全員） | `off` |
| 画面 | `NEXT_PUBLIC_RAG_STREAMING_LAW` | `off`・`admin`・`on`。それ以外の値と未設定はオフ | オフ（`amplify.yml` は `"off"`） |

- 法令のストリームを使えるのは、通常モードの対象（`RagStreamingAudience`／`NEXT_PUBLIC_RAG_STREAMING`）と法令の対象の**両方**に入る利用者だけ。`RagStreamingEnabled=false` の環境には経路そのものが無い。
- 管理者かどうかは、検証済みの ID トークンのグループ（`cognito:groups`）だけで決める。要求の本文の値は見ない。
- 先輩チャット（`includeKnowhow: true`、または `senpaiConversationId`・`senpaiTurnId` が付いた要求）は対象にしない。下の 1〜6 の検査を通った要求には **400** `ValidationError`（`Streaming supports the normal and law modes only`）を返す。法令の対象に入っている利用者でも、法令の対象が `off` でも同じ（8 の 403 より先に返す）。

**断る順と応答**（どれもストリームを始めずに、普通の JSON で返す）

1〜6 は同期の `POST /rag/query` と同じ順で、変えていない。2 つ以上に当たる要求には、先に当たったものを返す（例: 法令機能が無効な環境に、質問が空の法令の要求を送ると、400 ではなく 4 の 403 になる）。

1. 本文が JSON のオブジェクトでない（400 `ValidationError`）
2. 認証（401）
3. モード・先輩チャットの指定の誤り（400 `ValidationError`）。先輩チャットの識別子が付いた要求は、ここで先輩チャットを使える人（開発環境の管理者）かも確かめ、使えなければ **403** `FeatureUnavailable`「先輩チャットは開発環境の管理者のみ利用できます」
4. 法令機能が無効（**403** `FeatureUnavailable`「法令モードは利用できません」）。`POST /rag/query` と同じ条件・同じ応答。同期へ送り直しても同じ結果なので、**送り直さない**
5. 質問・絞り込みの誤り（400 `ValidationError`）
6. 会話の所有・モードの不一致・先輩チャットの相談との不一致（404 `NotFound`・409 `SessionModeMismatch`・409 `SenpaiConversationMismatch`）
7. ここまでを通った先輩チャットの要求（400 `ValidationError`。上のとおり）
8. 法令の対象の外（**403**。下の JSON）。検索・生成・保存・途中経過の前に返すので、呼び出し側は同じ質問を `POST /rag/query` へ 1 回だけ送ってよい

```json
{ "error": "Forbidden", "code": "StreamingNotAllowed", "message": "Streaming is not available for this user" }
```

画面は `code` が `StreamingNotAllowed` のときだけ同期でやり直す。`FeatureUnavailable` には `code` が無いので、やり直さない。

- 通常モードの対象の外（`RagStreamingAudience`）は、今までどおり本文を読む前に同じ 403 `StreamingNotAllowed` を返す。
- **以前との違い:** #250 の時点では、法令のストリームの要求は 400 `ValidationError`（`Streaming supports the normal mode only`）だった。既定（`off`）では 403 `StreamingNotAllowed` になる。

**イベントで法令に固有な点**（イベントの種類・項目は通常モードと同じ）

| イベント | 法令モードでの中身 |
| --- | --- |
| `context` | `modelFromQuestion` は常に `null` |
| `stage` search done | `count` は生成に渡す条文の件数（条文の全文補完の後の件数） |
| `sources` | 条文の全文補完の**後**、生成の前に送る。`pageCandidates` は空。`sourceDocuments` は上の「応答と法令出典」と同じ形で、`lawCitation`・`referenceCoverage`・`referenceCoverageReason` を含む（`done` と同じ値） |
| `delta` | 法令には冒頭の注記が無いので、最初の `delta` から生成した本文。つないだものは `done` の `content` と一致する |
| `done` | `POST /rag/query`（`mode: law`）の 200 の本文と同じ JSON |

- **該当なし:** 検索の結果が弱いときは、`stage` search の done（`count: 0`）の後、`sources` と `delta` を送らずに `done` を送る。`content` は同期と同じ定型文（「現行法令データから十分な根拠を確認できませんでした。…」）。
- **聞き返し:** 法令モードでは起きない（同期と同じ）。
- **API の引用（`LAW_GENERATION_CITATIONS`、#270）:** この経路では使わない（第 1 段。引用つきの送り方は設計 10.4 L7 で別に決める）。
- **途中で切れた時:** 画面は会話の履歴を `GET /chat/sessions/{sessionId}/messages?mode=law` で読み直す。
- **進み具合の文言（画面）:** 「法令を探しています」→「{n} 件の条文から回答を作っています」→「{n} 件の条文を確認・{s} 秒」。検索が 5 秒を超えたら、待ちの案内を足す（「法令を探しています。検索に時間がかかっています。このタブを開いたままなら、ほかのタブで作業していても検索は続きます」。通常モードの文と違い、秒数は言わない。法令の検索では計っていないため。後ろの一文は通常モードと同じ）。案内は、検索が終わると消える。止めた・途切れたときの案内は通常と同じ。
- **ログ:** 通常モードと同じ `rag_request` の 1 行（`streamed: true`・`firstEventMs`・`firstDeltaMs`）に `mode: law` が付く。対象の外で断った要求も `statusCode: 403` で 1 行出る。

## チャット履歴・評価・管理者の失敗一覧

> 最終検証: 2026-10-14 — #171・#174のdevelopマージとURLのmode引継ぎ・関連セッションmode保存をコードで照合。AWS反映・管理者画面の再表示成功は未確認。

| 操作 | 実装契約 |
| --- | --- |
| メッセージ保存 | user / assistantに`ragMode: normal|law`を保存。旧データの未設定値はnormal扱い。sourceDocumentsの法令出典も保存 |
| `GET /chat/sessions?mode=law` | 自分のlaw履歴。`normal`なら通常のみ、省略時は既存互換で全モード。未知値は400。各セッションに`ragMode`を返す |
| `GET /chat/sessions/{sessionId}/messages?mode=law` | 保存modeが違えば409。mode省略は既存互換。所有者以外の一般利用者は404。既存の管理者読取りは`readOnly=true`で維持 |
| `DELETE /chat/sessions/{sessionId}` | 既存の所有者限定削除。法令モード専用の削除APIは増やさない |
| 評価・要望 | 既存APIを使用。認可・文字数等の既存契約を維持 |
| 失敗一覧 | 項目に`ragMode`を返し、法令会話のリンクに`mode=law`を引き継ぐ。旧データはnormal |

URLのmodeが反映される前に履歴を取得して409になる問題の修正は[#171](https://github.com/yukiworkspace/EleKnowledge-AI/pull/171)で、要望の関連セッションのmode保存・返却は[#174](https://github.com/yukiworkspace/EleKnowledge-AI/pull/174)で、いずれも2026-10-10 JSTにdevelopへマージ済み。マージ済みであることと、Amplify・Lambdaへの反映および管理者画面での再表示成功は区別して記録する。

各メッセージのTTLは作成時から60日で、追質問しても古いメッセージの期限は延びない。通常チャットと法令チャットは入口・履歴が別であり、「通常／じっくり」という回答の深さとは別の軸である。

## 検証・運用への入口

- [公開・受入確認手順](../legal-chat-prerelease.md)
- [今回の確認記録](../verification-2026-10-09-legal-chat-prerelease.md)
- [法令RAG設計](../features/development/legal-rag-design.md)
- [対象法令一覧](../features/development/legal-rag-target-laws.md)
