---
status: joint-review-required
last-verified: 2026-11-19
related-code: []
---

# 共同確認: docs 直下の archive 候補の一覧（2026-11-19）

基準は `origin/develop`（8835c81）の `docs/` 直下 88 件。本書の作成では文書の移動、リンク修正、`status: production` 文書の改稿を行っていない。分類の基準は [ドキュメント管理方針](document-governance.md) §3 に従う。

## 1. 目的

入口を浅くするため、`docs/` 直下の旧文書を `docs/archive/` へ移す候補を一覧にする。移す前に mona と itai で合意を取り、合意前には移動しない。

## 2. 移さない理由

- 表 A の後継 [AWS Migration Runbook](aws-migration-runbook.md) は `status: draft`（`last-verified: 2026-08-27`）で、まだ正本として確定していない。後継が未確定のまま旧文書を移すと、旧文書の案内先が定まらない状態になる。
- governance §3 は、後継正本が確定し双方が確認した文書だけを archive に置くと定めている。
- 今回は移動、リンク修正、`status: production` 文書（[data-model.md](data-model.md)、[security.md](security.md)）の改稿を行わない。

## 3. 集計

| 分類 | 件数 | 意味 |
| --- | --- | --- |
| A | 5 | 後継が明記されている。後継が draft のため移動は保留 |
| B | 41 | 現行の正本・索引。上位に残す（本書の対象外） |
| C | 21 | 記録として残すが、入口から外してよい候補 |
| D | 21 | 判断できない。不明点を §5 に示す |

被リンク数は `git grep -F <ファイル名> origin/develop -- '*.md'` の一致行数で、自ファイルを除く。A・C・D の全件を 2026-11-19 に再計測し、候補一覧の数値と一致した。非 Markdown からの参照は別に記す。

## 4. 表 A: 後継が明確な 5 件

| ファイル | 後継 | 後継と言える根拠 | 被リンク（md） | リンクを直す場所 |
| --- | --- | --- | --- | --- |
| `QUICK_START.md` | aws-migration-runbook.md | 冒頭の WARNING が後継を案内 | 0 | なし |
| `DEPLOYMENT_GUIDE.md` | aws-migration-runbook.md、aws-resource-map.md | 冒頭の WARNING が後継を案内 | 1 | `deploy-request-2026-07-29-security-fix.md:81`（バッククォート内のパス記載。リンクではないが併せて更新するか判断） |
| `deployment-guide.md` | aws-migration-runbook.md、aws-resource-map.md | 冒頭の WARNING が後継を案内 | 3 | `QUICK_START.md:250`、`sam-deploy-handoff.md:20`、`deploy-request-2026-07-29-security-fix.md:81`。非 Markdown は `infrastructure/sam/phase2-template.yaml:546` のコメント（コードも修正） |
| `deployment.md` | aws-migration-runbook.md | frontmatter が `status: legacy`。`sam-deploy-handoff.md:20` は新規構築の案内先を runbook とする | 3 | `spec.md:112`（索引のリンク）、`document-governance.md:22`、`sam-deploy-handoff.md:20` |
| `knowledge-base-setup.md` | aws-migration-runbook.md（Bedrock 設定節） | 冒頭の WARNING が後継を案内 | 2 | `kb-change-requests.md:38`、`pdf-splitter-setup.md:108` |

注意:

- `DEPLOYMENT_GUIDE.md` と `deployment-guide.md` は大文字小文字の違いだけの別名である。両方とも `docs/` に追跡されているが、大文字小文字を区別しないファイルシステムでは同じフォルダに共存できず、checkout で衝突するおそれがある。移動の前に扱いを決める（§6）。
- `deployment.md` の索引リンク（`spec.md:112`）は、移動より先に差し替えが必要である。

追記（2026-11-20、`docs/` 直下の外）:

| ファイル | 後継 | 後継と言える根拠 | 被リンク（md） | リンクを直す場所 |
| --- | --- | --- | --- | --- |
| `issues/2026-05-27-aws-tokyo-migration-runbook.md` | aws-migration-runbook.md | 2026-05 の移行準備の作業依頼。手順の本体は runbook 側にある | 0 | なし |

- 表 A と同じく、後継の `aws-migration-runbook.md` が確定するまで移動しない。東京移行が終わっているかは本文から確認できないため、移動の前に itai に確認する。

## 5. 表 C と表 D

### 表 C: 記録として残すが入口から外せる候補（21 件）

| ファイル | 後継の有無 | 被リンク | メモ |
| --- | --- | --- | --- |
| aws-permissions-datautl-bple-mebs.md | なし | 0 | ファイル名と見出しに個人のローカル AWS プロファイル名を含む。§6 で扱いを確認 |
| code-review-2026-07-29.md | なし | 1 | 指摘の対応状況は未確認 |
| decisions-2026-09-10-pr-conversation.md | ops-ai-driven-dev.md（PR 会話ルール） | 2 | 経緯の記録 |
| deploy-request-2026-07-29-announcements.md | なし（完了記録を本文から確認できない） | 0 | 実施済みか確認してから移動 |
| deploy-request-2026-07-29-security-fix.md | なし（task-history.md が経過を補完） | 0 | 本文が DEPLOYMENT_GUIDE と deployment-guide を古いと明記 |
| deploy-request-2026-07-29-ui-troubleshooting-admin.md | なし（完了記録を本文から確認できない） | 0 | 実施済みか確認してから移動 |
| e2e-checklist-2026-08-27-doc-auth.md | verification-2026-08-26-rag-citation-live-test.md | 0 | 定義書。結果は検証記録側にある |
| eval-2026-09-09-model-bakeoff-jp.md | eval-2026-09-09-model-bakeoff.md | 1 | 本文が『決定の根拠ではない参考版』と明記 |
| eval-2026-09-09-model-bakeoff.md | 本文内の判定と ops-runbook.md の採用条件 | 3 | 判定完了の記録として保持 |
| impl-log-2026-07-29-clarify-and-page.md | なし | 6 | 月次索引に掲載済み |
| impl-log-2026-09-24-rag-retrieval-layer.md | なし | 0 | 月次索引 impl-log-2026-09-index.md に未掲載。移動前に追記 |
| joint-review-2026-07-29-product-direction.md | PRODUCT_INTENT.md（両者とも draft） | 1 | 製品意図の確定後に再判定 |
| kb-unindexed-2026-08-26.txt | verification-2026-08-26-kb-vqv-metadata.md §6（出典） | md 0 / 非 md 2 | `scripts/generate_kb_metadata_catalog.py:9,19` の既定パス。移動時にスクリプトも修正 |
| rag-model-filter-mapping-2026-08-26.md | なし（現行は decisions-2026-08-21-model-scope.md と api/rag.md） | 4 | 非 md: `lambda/rag/rag-function/app.py:265,282` のコメント（コード修正） |
| survey-2026-07-29-hard-to-retrieve-counts.md | verification-2026-08-26-kb-vqv-metadata.md、kb-metadata-catalog-2026-08-26.md | 5 | 非 md: `.cursor/rules/rag-search-principles.mdc:44`（`.mdc` 修正） |
| survey-2026-09-24-agentic-rag.md | なし（判断の場は design-2026-09-24-rag-two-modes.md） | 4 | 移動時は参照元の索引リンクを修正 |
| survey-2026-10-01-knowhow-flywheel.md | design-2026-10-01-knowhow-flywheel.md | 3 | 移動時は参照元のリンクを修正 |
| task-history.md | なし（継続更新される履歴） | 1 | 移動より索引化を優先 |
| verification-2026-08-26-rag-citation-live-test.md | なし | 1 | PR #50・#56〜#58 の実機確認記録 |
| verification-2026-09-30-current-state.md | なし（後続方針は document-governance.md） | 1 | 2026-09-30 時点の文書整備状況 |
| verify-checklist-2026-07-29-kb-filter.md | verification-2026-08-26-kb-vqv-metadata.md（結果の正本と明記） | 7 | 非 md: `.cursor/rules/rag-search-principles.mdc:33`（`.mdc` 修正） |

### 表 D: 判断できない 21 件

| ファイル | 被リンク | 不明な点 |
| --- | --- | --- |
| CHAT_IMPLEMENTATION.md | 0 | 日付・frontmatter がない。features/production/phase2-rag-chat.md と関係するが、正本かどうか未確定 |
| CUSTOM_ORCHESTRATION_FORMAT.md | 0 | Bedrock Agent 方式の現況との照合が必要 |
| PATH_SETUP.md | 0 | Windows の AWS CLI PATH 手順が現行か未確認 |
| PHASE3_E2E_TEST.md | 0 | 2026-05-22 時点の文書。後継の明記なし |
| agent-spec.md | 5 | 正本か未確定。現行仕様の前提として参照されている |
| aws-migration-inventory.md | 3 | `status: draft`。aws-resource-map.md・runbook と役割が重なる。移行完了の判定が未確定 |
| concept-2026-10-19-kougi-senpai-knowledge-cycle.md | 4 | 後継候補は design-2026-10-01-knowhow-flywheel.md だが明記なし |
| concept-2026-10-21-product-domain-knowledge.md | 5 | 『初期構想』。後継の明記なし |
| decisions-2026-09-17-global-sonnet5-user-verification.md | 2 | `status: draft`。運用が現行か未確認。採用条件の正本は ops-runbook.md |
| decisions-2026-09-24-rag-two-modes.md | 7 | `status: draft`。design-2026-09-24-rag-two-modes.md §11 と decisions-2026-11-12-issue-focus.md で再決定中 |
| design-2026-07-29-clarify-and-page.md | 4 | v0 実装済み。後継設計の明記なし。design-2026-09-24-rag-two-modes.md との関係が未確認 |
| design-2026-07-29-improvement-proposals.md | 4 | api/chat.md が現行 API の根拠として参照。参照が残る限り移動できない |
| design-2026-09-10-metrics-v2.md | 4 | dashboard v2 が §6・§7・§11 を置換すると明記。§3〜§5 は未置換で、部分的な扱いを決める必要がある |
| eval-2026-09-25-golden-set-v2.md | 5 | 候補段階。正式採用の記録は未確認 |
| kb-metadata-catalog.tsv | md 8 / 非 md あり | 旧版。後継は kb-metadata-catalog-2026-08-26.md。design-2026-11-17-target-experience.md が『種』として参照し、`scripts/generate_kb_metadata_catalog.py:98` と `.cursor/rules/rag-search-principles.mdc:43` も参照 |
| pdf-splitter-setup.md | 0 | 後継なし。自動分割は保留と明記。knowledge-base-setup.md（表 A）を参照 |
| request-2026-08-26-kb-datasource-fixes.md | 0 | 正本は GitHub issue #53。完了状況は issue 側で未確認 |
| review-2026-08-26-kb-model-type-filter-premise.md | 0 | `status: joint-review-required`。共同確認待ちのため、移動前に確認が必要 |
| review-2026-11-17-consulting-session.md | 4 | 最新の AI 診断記録。提言の採否は未確認 |
| sites_spec.md | 0 | 後継なし。data-model.md に sites テーブルの記載を確認できない。旧 us-east-1 の ARN を含む |
| troubleshooting-guide.md | 0 | 後継候補は agent-spec.md だが明記なし。日付は 2026-02-04 のみ |

## 6. 気づいた点

- 月次索引 `impl-log-2026-09-index.md` に `impl-log-2026-09-24-rag-retrieval-layer.md` が載っていない（`git grep` で 0 件）。移動とは別に索引へ追記が必要。
- `aws-permissions-datautl-bple-mebs.md` はファイル名と見出しに個人のローカル AWS プロファイル名を含む。プロファイル名そのものは本書に書かない。AGENTS.md の「共有ルールと個人設定の境界」に照らし、公開範囲とファイル名の扱いを決める必要がある。
- `DEPLOYMENT_GUIDE.md` と `deployment-guide.md` の大文字小文字違い（§4）は、移動より前に片方の扱いを決める必要がある。
- `status: production` の `data-model.md` と `security.md` は本件で動かさない。変更する場合は AGENTS.md に従い、事前確認を得る。

## 7. itai に聞くこと

1. aws-migration-runbook.md を AWS 移行の正本として確定する作業に入ってよいか（Yes / No）。
2. 表 A の 5 件は、runbook の確定後にリンク修正と併せて移動してよいか（Yes / No）。
3. 表 C の 21 件を、spec.md と README の入口から外してよいか（Yes / No）。

## 8. 合意後の手順（案）

1. 表 A: runbook 確定後、直接リンク・非 Markdown の参照を直し、`git mv` で `docs/archive/` へ移す。同じ PR で行う。
2. 表 C: 入口からのリンクを外してから、必要に応じて archive へ移す。
3. 表 D: 文書ごとに判断し、本書では決めない。
