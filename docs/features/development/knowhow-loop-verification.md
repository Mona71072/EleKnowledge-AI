---
status: development
last-verified: 2026-11-19
related-code:
  - scripts/knowledge/loop_metrics.py
  - tests/unit/test_loop_metrics.py
  - lambda/rag/rag-function/app.py
  - lambda/rag/rag-function/telemetry.py
  - tests/integration/test_knowhow_published_index.py
  - .github/workflows/ci.yml
  - lambda/chat/chat-management/app.py
  - lambda/metrics/aggregator/app.py
  - lambda/knowledge/common-knowledge/service.py
  - lambda/knowledge/common-knowledge/aws_adapters.py
  - lambda/rag/knowhow-rewrite/app.py
  - lambda/rag/knowhow-rewrite/rewrite_input.py
  - frontend/src/app/chat/page.tsx
  - frontend/src/hooks/useOfficialKbGap.ts
  - frontend/src/components/chat/ChatMessageBubble.tsx
  - frontend/src/lib/knowledge-gap-request.mjs
  - frontend/src/components/knowledge/common-knowledge-inbox.tsx
  - frontend/src/components/knowledge/useKnowhowRewrite.ts
  - frontend/src/components/knowledge/KnowhowRewritePanel.tsx
  - tests/integration/test_common_knowledge_intake.py
  - tests/unit/test_rag_knowhow_card_ids.py
  - frontend/src/components/knowledge/GapCandidateAction.tsx
  - frontend/src/lib/knowledge-gap-contribution.mjs
  - frontend/tests/knowledge-gap-contribution.test.mjs
  - frontend/tests/common-knowledge-source.test.mjs
  - scripts/knowledge/snapshot_published_cards.py
  - scripts/knowledge/build-senpai-index.mjs
  - infrastructure/sam/phase2-template.yaml
  - infrastructure/sam/common-knowledge-itai-template.yaml
---

# ノウハウ改善ループの検証計画

> **mona ブランチでの計画。共同確認・成功基準の決定ではない。** 成功基準は未記入で、mona が決める。
> 仕様そのもの（何を作るか）は [knowhow-improvement-loop.md](knowhow-improvement-loop.md) を参照する。本書は「作ったループが実際に回り、答えを良くしているか」を測る計画である。

最終検証: 2026-11-19 — §7 の G1〜G4・G5（バックエンドと手入力の経路）・G10 を実装（コミット 3d982bd、続けて研究画面の候補登録）。合成データの単体・統合テストで確認。AWS の実データ・実モデル・ブラウザでの操作は未確認。

## 1. 目的

未回答（`not_found` または 👎）になった質問から、管理者が AI 案を作り、Yes/No または指示で直し、公開したあと、**同じ種類の質問に答えられるようになったか**を、週ごとの件数で見る。

問いは 2 つ。

1. ループは回っているか（未回答 → 候補 → 判断 → 作り直し → 公開 が、どこで止まっているか）。
2. 回っていたら、利用者の再質問が実際に答えられるようになったか。

## 2. 期間と対象

- 期間: 2〜3 週間。開始日は mona が決め、本書の §8 に記録する。
- 環境: dev のみ。本番では実施しない。
- 対象者: 管理者の mona・itai のみ。現場の利用者には「候補として送る」導線の案内を出さない。
- 試行前の 2 週間を基準線（baseline）として、同じ集計を流す（`--loop-start` で期間を分ける）。試行前にも未回答は起きているため、比較が取れる。

## 3. 前提（有効化・配置）

| 項目 | 現状（コードで確認した値） | 試行前に確認すること |
|---|---|---|
| 書き換え AI | SAM `KnowhowRewriteEnabled`（既定 `false`、`infrastructure/sam/phase2-template.yaml:94`）。Lambda 側は `ENVIRONMENT=dev` かつ `KNOWHOW_REWRITE_ENABLED=true` かつ admin のみ（`lambda/rag/knowhow-rewrite/app.py:63-68`） | 両方の値が dev で true になっているか |
| 画面の書き換えボタン | `NEXT_PUBLIC_ENABLE_KNOWHOW_REWRITE=true`（`frontend/src/components/knowledge/KnowhowRewritePanel.tsx:121`） | ビルドに埋め込まれているか |
| 共通知識（候補・版・公開） | SAM `CommonKnowledgeEnabled`（既定 `false`、`infrastructure/sam/common-knowledge-itai-template.yaml:26-30`）。環境変数 `COMMON_KNOWLEDGE_ENABLED` | dev で true、台帳・作業版・公開版の各バケットが設定済みか |
| 先輩チャットの索引 | `KNOWHOW_ENABLED`、`KNOWHOW_INDEX_BUCKET` / `KNOWHOW_INDEX_KEY`（`lambda/rag/rag-function/app.py:125-127`、テンプレートは `phase2-template.yaml:829-830`） | 公開版から作った索引の S3 配置。**配置は itai が行う** |
| ループ専用フラグ | `KnowhowImprovementLoopEnabled` は仕様書にのみ提案されており、コードにはまだ無い（`grep` で確認） | 試行前に実装するか、既存フラグだけで回すかを決める |
| 利用者の注意 | 未回答からの候補化（§7 の G1）は、チャットの「ノウハウカードの候補にする」から研究画面（`/admin/knowledge/research`）を開き、管理者が「この未回答をカード候補として登録」を押して行う。自動では作らない | 試行中の運用ルールを §8 に書く |

既存フラグだけで「未回答 → 候補（手入力）→ 書き換え → 判断 → 公開 → 索引」まで回せる。未回答と候補を結ぶ `originRef` は、候補を作る経路が配線されるまで実データに入らない。G1 が配線されるまでは未回答由来の候補は 0 件のままで、補い方は §8 に決める。

## 4. 手順

### 4.1 週次の集計（毎週月曜 JST に前週分を集計）

1. **チャットログ（chatlogs）**: 読み取りのみの Query で取る。Scan は使わない。

   ```bash
   LOOP_METRICS_SALT='<mona と itai だけが知る値>' \
   ~/.venvs/eleknowledge/bin/python scripts/knowledge/loop_metrics.py \
     --dynamodb-table <chatlogs テーブル名> --since 2026-11-16 --until 2026-11-22
   ```

   読み取り権限は `dynamodb:Query` のみ（GSI `metricDayShard-timestamp-index`）。`--max-rows`（既定 200,000）を超えると止まる。
   代わりに管理者が書き出した JSON Lines を `--chatlogs FILE` で渡してもよい（現時点では書き出し手段が無いので G6 を参照）。

2. **台帳（候補・Yes/No・公開・停止）**: `--ledger FILE` に JSON Lines を渡す。各行は `"kind": "candidate"`（`submittedAt`、`state`、任意の `intakeKind`、任意の `originRef`（`{id, revision}`、`id` は SHA-256 16 進））か `"kind": "event"`（`role`、`target`、`at`、`result`、`reason`、任意の `source`）。台帳の書き出し手段は無い（G7）。書き出しを作るまでは、この項目は「未計測」と注記され、表は 0 になる。

3. **AI 案の生成ログ**: CloudWatch Logs Insights で `knowhow_rewrite` を書き出し、`--rewrite-logs FILE` に渡す。

   ```
   fields @timestamp, event, stage, status, attempt, hasInstruction, knowledgeRef
   | filter event = "knowhow_rewrite"
   | sort @timestamp
   ```

   `knowledgeRef` は knowledgeId の SHA-256 で、照合用。指示本文・カード本文は出ない。

4. 次のコマンドで表を出す。`--loop-start` で試行期間の開始日（JST）を渡す。

   ```bash
   ~/.venvs/eleknowledge/bin/python scripts/knowledge/loop_metrics.py \
     --chatlogs chat.jsonl --ledger ledger.jsonl --rewrite-logs rewrite.jsonl \
     --loop-start 2026-11-23 [--json]
   ```

5. 表と注記を、週の記録（§8）へ転記する。注記に出る「計測できない」項目は、その週の結論に使わない。

### 4.2 出力を見るときの注意

- 出力は件数と週だけ。質問文・利用者 ID・メッセージ ID は出ない。利用者 ID と質問文は、ソルト付きハッシュに変えてから照合する（`LOOP_METRICS_SALT` は共有しない。変えると同じ人の照合が変わる）。
- 管理者 2 名の dev 利用なので、1 週あたりの件数は少ない。割合は分母が小さいと大きく動く。週ごとの割合より、試行全体の件数と、試行前 2 週との差を見る。統計的な有意差は主張しない。
- 「再質問あり」が 0 の週は、答えられた率は `-`（算出不能）になる。

## 5. 指標の定義

| 列 | 定義（`loop_metrics.py` の処理） |
|---|---|
| 未回答 | アシスタントの回答で `responseType = not_found` または `feedback = bad` のもの。同じ `sessionId` と `messageId` は 1 件。週は JST の月曜始まり。 |
| 候補（未回答由来） | 台帳の候補のうち `intakeKind` が `not_found` または `feedback_bad`。 |
| 候補（未回答と照合） | 上の候補のうち、`originRef.id` が、期間内の未回答の回答の messageId の SHA-256 と一致するもの。照合はハッシュ同士で行い、生の ID は出さない。 |
| 候補（由来不明） | `intakeKind` が無い候補（旧い記録）と `manual`（手入力）。未回答由来ではない。 |
| Yes（作業版保存） | 台帳の `role = edit` で `result.workingRevision` を持つ行。 |
| No（却下） | 台帳の `role = edit` で `result.state = rejected`。 |
| AI案由来の判断（Yes/No） | Yes / No の行のうち `source = ai_proposal`。画面がまだ `source` を送らないため、現時点では 0 になる（G5）。 |
| AI 案 成功 | `knowhow_rewrite` のうち `stage = validate` かつ `status = ok`。うち作り直し（`attempt` が 2 以上）と、うち指示付き（`hasInstruction = true`）を別列で数える。`attempt` の無い旧い行は初回・指示なしとして数える（G4）。 |
| AI 案 失敗・拒否 | `knowhow_rewrite` のうち `status` が `rejected` / `throttled` / `timeout` / `error`（入力段階の拒否を含む）。 |
| 公開（枚） | 台帳の `role = publish` で `target` が `publication:` のもの。週内は `knowledgeId` の重複を除く。合計は全期間で重複を除く。 |
| 停止（枚） | 同じく `target` が `withdrawal:`。 |
| 再質問あり | 未回答の回答の直前にあった質問（同じ会話内の直前の利用者発話）と、**同じ利用者**が **14 日以内**に、**同じ正規化した質問**を再び送った件数。正規化は NFKC・小文字化・空白と句読点の除去。最初の再質問だけを数える。 |
| 再質問で答えられた | 再質問への回答が `responseType = pages`（`not_found` や `clarify` ではない）かつ `feedback` が `bad` でないもの。 |
| 答えられた率 | 再質問で答えられた ÷ 再質問あり。 |
| ループ公開カードで答えた率 | 答えられたもののうち、回答生成に渡したカード（`knowhowCardIds`、または `knowhow` の `knowledgeId`、または `sourceDocuments` の `sourceUri` の `KH-…md`）が、試行期間中にループで公開されていた（台帳の公開時刻が回答より前）もの ÷ 再質問あり。`knowhowCardIds` は本修正以降の通常チャットの回答にだけ入る。「引用」は本文で実際に使ったかではなく、生成に渡したかで数える（本文での引用は未確認）。 |

「答えられた」は pages 応答と 👎 なしで判定する。内容が正しいかは機械判定できない。正しさは、管理者が再質問の回答を読んで確かめる（§6 の判定 B）。

## 6. 成功基準

**案 A を採用（mona 決定、2026-11-19）。** 判定 B（内容の正しさ）は数字では決まらないため、別に記録する（下記）。

- **案 A（採用）:** 試行期間の答えられた率が、試行前 2 週の答えられた率より 10 ポイント以上高い。かつ、未回答の 50% 以上に候補（由来つき）が付く。

  注意: 後半の「候補（由来つき）」は、研究画面からの候補登録（G1）で計測できる。ただし候補になるのは、管理者が未回答ごとに登録を押したものだけ。押さなかった未回答は未回答の件数には入るが、候補にはならない。

- 案 B・案 C は採用しない（参考として残す）。
  - 案 B（標準）: 答えられた率が試行前より 20 ポイント以上高い。かつ、再質問で答えられたものの 30% 以上がループ公開カード経由。かつ、Yes/No の判断が出た候補の 90% 以上が 7 日以内に判断されている。
  - 案 C（厳しめ）: 答えられた率が試行前より 30 ポイント以上高い。かつ、ループ公開カード経由が 50% 以上。かつ、AI 案の差分を管理者が全件確認し、根拠にない事実の追加が 0 件。

判定 B（内容の正しさ）は数字では決まらない。案 A でも、管理者が「答えが正しい」と確認した件数を別に記録する。

## 7. 足りない記録（この計画で見つけた gap）

ソースを読んだ結果、ループの各段階で次の記録が無い。各 gap は、試行前に直すか、手作業で補うかを決める（§8）。

| # | 段階 | 現状（根拠） | 直し方と状態 |
|---|---|---|---|
| G1 | 未回答 → 候補 | 「ノウハウカードの候補にする」は `openOfficialKbGap` で `storeKnowledgeGapRequest({kind:'official_kb'})` を呼び、sessionStorage に `{version, kind}` だけを置いて研究画面へ移る（受け渡しは `frontend/src/hooks/useOfficialKbGap.ts`、ボタンは `frontend/src/components/chat/ChatMessageBubble.tsx`。2026-11-23 のチャット画面の分割で `chat/page.tsx` から移した。`frontend/src/lib/knowledge-gap-request.mjs:14-24`）。**未回答の messageId も候補も作られない。** | **対応済み（3d982bd と続けての研究画面の登録）。** 送信側: 押した回答の messageId の SHA-256（`gapOriginRef`）と `intakeKind: not_found` だけを marker に入れる（`useOfficialKbGap.ts`）。研究画面（`KnowledgeWorkbench.tsx`）は marker を読み、「この未回答をカード候補として登録」（`GapCandidateAction.tsx`）で `POST /contributions` を送る。本文は管理者が入力した要約と文脈だけ。要求の組み立ては `knowledge-gap-contribution.mjs`。登録の可否と共有の許可はサーバーが決める。注意: 登録はこの画面で管理者が押した分だけ。 |
| G2 | 候補の由来 | 候補スキーマに由来が無い（`lambda/knowledge/common-knowledge/service.py:170-219`）。受信箱の登録は管理者の手入力フォーム（`frontend/src/components/knowledge/common-knowledge-inbox.tsx:143`）。 | **対応済み（バックエンド、3d982bd）。** `contribute` が任意の `intakeKind`（`not_found` / `feedback_bad` / `manual`、既定 `manual`）を受け、確認 hash に含める。未回答由来は `candidateType: request` と 64 桁 16 進の `originRef.id` に限る。冪等キーは変えない（同じ originRef で由来が違えば 409）。旧い記録は読める。受信箱の手入力フォームは `intakeKind` を送らないため、手入力は `manual` になる。 |
| G3 | 未回答 ↔ 候補 の相互参照 | chatlog に候補 ID が無く、候補に messageId が無い（`lambda/rag/rag-function/app.py:652-661`）。 | **部分対応（3d982bd）。** 候補の `originRef.id`（SHA-256）と、期間内の未回答の回答の messageId の SHA-256 を `loop_metrics.py` が照合する（列「候補（未回答と照合）」）。生の messageId は保存しない。G1 が未配線のため、実データでは 0 件のまま。 |
| G4 | AI案の作り直し | 書き換えログは `stage`、`status`、件数（`targetCount`、`evidenceCount`、`changedCount` など）だけ（`lambda/rag/knowhow-rewrite/app.py:35-42,105,121-123`）。候補 ID も、指示の有無も、前回案の有無も無い。リクエストに候補 ID は無い（`frontend/src/lib/knowhow-rewrite-request.mjs:100-128`）。 | **対応済み（3d982bd）。** 要求に任意の `attempt`（1〜100 の整数）を足し、画面が履歴の件数から数えて送る（`useKnowhowRewrite.ts`）。構造化ログに `attempt`、`hasInstruction`、`knowledgeRef`（knowledgeId の SHA-256）を足した。指示本文・カード本文は出さない。候補 ID ではなく knowledgeRef で結ぶ（候補化が未配線のため）。前回案の有無（`hasPreviousProposal`）は未追加。 |
| G5 | Yes/No の出所 | 作業版の保存（`service.py:355-398`）と却下（`service.py:262-279`）は台帳の `event` 行になる（`service.py:157-163`）。ただし AI 案由来か手動編集かは区別できない。指示の本文は台帳に入らない（書き換えは台帳を通らない）。 | **部分対応。** 台帳は任意の `source`（`ai_proposal` / `manual`）を受け、版の本体（ハッシュ対象）には入れない（3d982bd）。受信箱の手入力の作業版保存と却下は `source: manual` を明示して送る（`common-knowledge-inbox.tsx`）。**未配線（AI 案）:** AI 案の採用（`KnowhowCardCheck` の「本文に反映」）は `KnowledgeWorkbench` の画面内の本文を書き換えるだけで、台帳には届かない。`ai_proposal` を送る地点が無いため、送る経路は設計判断が要る（共通知識の版へ送るか、画面の採用を台帳に記録するか）。指示本文は台帳に入れていない（仕様 §4.2 の履歴 API は未実装、G8）。 |
| G6 | チャットログの書き出し | 管理者が書き出す手段が無い。管理者向けの失敗一覧 API は `Scan` を使う（`lambda/chat/chat-management/app.py:937,1082`、`list_failure_messages` は 854 行〜）。`AGENTS.md` の「DynamoDB Scan の常用禁止」に反する。 | 本スクリプトは Query のみ（§4.1）。失敗一覧 API は、日別 GSI の Query に置き換える（この PR では触っていない）。 |
| G7 | 台帳の書き出し | 台帳は DynamoDB（`COMMON_KNOWLEDGE_LEDGER_TABLE`）。`event` 行を時刻で引く GSI が無く、一覧 API も無い（`aws_adapters.py` の `DynamoDbLedger`）。 | 読み取りのみの書き出しスクリプトを作る。時刻の GSI が要るかは、件数を見て決める。 |
| G8 | 提案・指示・判断の履歴 | 書き換えの案と指示は React の state にだけある（`frontend/src/components/knowledge/useKnowhowRewrite.ts:32-34,92,113`）。カード確認の Yes/No も同じく state で、保存されない（`useKnowhowRewrite.ts:29-30`）。仕様 §4.2 の `POST /knowledge/contributions/{id}/improvements` は未実装（`grep` で確認）。 | 仕様 §4.2 の履歴 API を作る。試行前に作れないなら、試行中は管理者の判断を手で記録する欄を作る。 |
| G9 | 公開 → 索引 → 次のチャット | 公開は manifest と `publish` 行で残る（`service.py:616-641`、`aws_adapters.py:286-301`）。索引は `snapshot_published_cards.py:31-60` が `out/published.json` を書き、`build-senpai-index.mjs build-published` が `.private-knowhow/index-published.json` を作る（`scripts/knowledge/build-senpai-index.mjs:457-476`）。**索引を S3 へ置いた記録、RAG がその版を使った記録は無い**（`KNOWHOW_INDEX_KEY` は SAM パラメータ、`phase2-template.yaml:829-830`）。 | 索引の配置時に、公開版（`releaseId`、`sha256`、件数）を台帳に 1 行残す。RAG の起動時に索引の版をログに出す。 |
| G10 | 候補の由来と再質問の結び付き | 通常チャットの回答は、`knowhow` を senpai 由来の回答でしか保存しない（`lambda/rag/rag-function/app.py:704-705`）。通常チャットは `sourceDocuments` の `sourceUri` だけ。カード ID が引用に残るかは、実データで確かめていない。 | **対応済み（3d982bd）。** 通常チャットの回答（pages）が生成に渡したカードの ID を `knowhowCardIds`（`KH-` 形式のみ、重複なし、最大 20）として assistant の行に保存する。本文・引用全文は残さない。「引用」は生成に渡したカードで、本文で実際に使ったかは未確認。 |
| G11 | 指標の確認用の日次集計 | 日次の集計（`lambda/metrics/aggregator/app.py:662-678`）は `notFound`、`unreached`、`feedbackBad` を残す。候補や判断は含まない。 | 本スクリプトの合計と突き合わせる。直す必要は無い。 |

## 8. 試行の記録（mona・itai が埋める）

| 項目 | 記入 |
|---|---|
| 試行開始日（JST）・終了日 | 未記入 |
| 基準線（試行前 2 週）の期間 | 未記入 |
| G1〜G3 の手作業での補い方（誰が、いつ、どの台帳に） | 不要（記録を足したため）。未回答からの候補は研究画面の登録で `originRef` と `intakeKind` が付く。注意: 押した未回答だけが候補になる。手で候補を作った場合は `manual` になり、未回答由来には数えられない |
| 成功基準（案 A / B / C のどれを採るか、または別の基準） | 案 A を採用（mona 決定、2026-11-19）。後半の「候補（由来つき）」は、研究画面の登録で計測できる（§6 参照） |
| 判定 B（内容の正しさ）の確認者と方法 | 未記入 |
| 週次の表（週ごとに §4.1 の出力を転記） | 未記入 |
| 試行中に見つけた利用上の問題 | 未記入 |

### 内部開発PCでのCI修正確認（2026-11-20）

> 最終検証: 2026-11-20 — PR #240 のCI依存順と索引検査をローカルで部分確認。Linux CI・Pythonテストは未確認。

- CI修正: `npm ci` を統合テストより前へ移動し、統合テストが呼ぶ索引ビルダーの依存を解決できるようにした。失敗時はビルダーの stdout / stderr を pytest に表示する。
- 確認済み: workflow YAML の構文と npm 導入順、`node scripts/knowledge/build-senpai-index.mjs check .`（398/398）、`git diff --check`。
- このPCで未確認: Python が利用できないため、`python -m pytest tests/unit -q` と `python -m pytest tests/integration -q` は未実行。Linux GitHub Actions の全結果も未確認。
- Windows上の `node --test frontend/tests/*.test.mjs` は697成功・5失敗・1 skip。失敗は Python 実行エイリアスなし、symlink作成権限、POSIX `/var/tmp` 前提、CRLF/LF差によるもの。Linux CIでの結果と混同しない。
- 別の開発PCで次を実行し、結果を記録すること:

  ```bash
  python -m pytest tests/unit -q
  python -m pytest tests/integration -q
  ```

## 9. 関連

- 仕様: [knowhow-improvement-loop.md](knowhow-improvement-loop.md)（§4.2 の履歴、§7 の段階 S1〜S4）
- 書き換え契約: [knowhow-rewrite-proposal-contract.md](knowhow-rewrite-proposal-contract.md)
- 集計の正本: `scripts/knowledge/loop_metrics.py`（テスト: `tests/unit/test_loop_metrics.py`）
