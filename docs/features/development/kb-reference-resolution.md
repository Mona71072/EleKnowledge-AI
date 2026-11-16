---
status: development
last-verified: 2026-11-16
related-code:
  - scripts/knowledge/resolve_kb_refs.py
  - tests/unit/test_resolve_kb_refs.py
  - lambda/rag/rag-function/knowhow_retrieval.py
  - tests/unit/test_knowhow_retrieval.py
  - scripts/knowledge/build-senpai-index.mjs
  - knowledge/CONTRACT.md
  - knowledge/KB-REF-WORKFLOW.md
---

# KB資料番号の照合と別枠検索

PR #212 の合意済み設計（`docs/design-2026-11-13-knowhow-pinned-retrieval.md` §4.1・§4.3）に沿い、KB根拠の保守的な照合と別枠検索の純粋処理を実装する。AWSの呼出、カードの更新、RAG実行経路への配線は行わない。

## 実装済み

- `scripts/knowledge/resolve_kb_refs.py` に照合正本を一本化した。完全一致 → 版記号だけ違う候補（J / B / E 優先）→ その他の前方一致は候補提示 → 無ければ `not_in_catalog` の順とする。候補が一意でも追補・枝番・別番号は自動採用しない。同順位候補も曖昧として返す。
- 既存の `DOC_ALIASES`、`LIST_LABEL_TO_CATALOG_STEM`、`RELATED_IN_CATALOG`、JSONLの既存項目を維持し、`match_kind: version_suffix` と `kb_resolved_at` を追加した。
- 空一覧は例外にする。S3取得関数はページング、continuation token、各 `.metadata.json` のJSONとfilenameを検査し、取得日時・件数・prefix・完了状態を返す。失敗・欠落・空一覧は不完全一覧の例外とする。AWSアクセスはしていない。
- 静的一覧を使う既存CLI経路は維持した。出力には `source_type: static_snapshot`、`catalog_as_of`、`current_presence_proven: false` を付け、現在のKBにある証明にはしない。
- 公開検査関数は契約状態、filename要件、下書き許容を検証する。公開済みスナップショット向け `audit-published-kb-refs` は違反のみを出す報告モード。
- `knowhow_retrieval.py` にヒント抽出、filenameフィルタ合成、選別結果への追加処理を追加した。ヒントは `catalog_matched` / `content_reviewed` とfilenameが揃う根拠だけを使い、任意のKB現存確認一覧が渡された場合はその集合にも含まれる名前だけに絞る。別枠は既存20件を置き換えず、score 0.40以上、重複除外、資料ごと1件を優先して最大2件、追加後も資料ごと4件までとする。
- `derive_kb_hints` は既存呼出側との互換のため残した。配線変更時に別枠検索へ置き換える。

## 公開検査の適用範囲

公開済みカードの索引作成は `scripts/knowledge/build-senpai-index.mjs` の `buildPublishedIndex`。既存カードの多くは `pending` のままであり、ここに一律の強制検査を入れると公開索引の生成を止める。よってこの変更では既存カードに強制せず、報告モードを追加した。将来の公開操作へ強制ゲートを接続するには、既存カードの改版と違反の解消が前提となる。カード本文は変更していない。

## 未実装

- 実カード115枚の根拠改版、人が選ぶ7件
- AWS一覧取得の実行と、索引作成時のKB現存確認
- `app.py`・調査ジョブへの別枠検索配線（今回の純粋関数は弱い検索・`not_found` 判定へ影響しない）
- 呼び出し側での取扱機種スコープ後処理と失敗・時間切れ時の配線。追加関数のdocstringは同後処理を前提とする
- 検索トレース `knowhow_pinned` は itai の別PR

合成テストは純粋処理のみを確認する。実カードの内容妥当性、KB上の現存、実検索品質、AWS動作は確認していない。

## 作業報告（2026-11-16）

### 変更ファイル

- `scripts/knowledge/resolve_kb_refs.py`、`tests/unit/test_resolve_kb_refs.py`
- `lambda/rag/rag-function/knowhow_retrieval.py`、`tests/unit/test_knowhow_retrieval.py`
- `scripts/knowledge/build-senpai-index.mjs`
- `frontend/src/lib/knowledge-research.mjs`、`frontend/tests/knowledge-index-build.test.mjs`、`frontend/tests/knowledge-markdown-contract.test.mjs`
- `knowledge/CONTRACT.md`、`knowledge/KB-REF-WORKFLOW.md`、`spec.md`
- 本文書

### 互換性・公開検査

従来の解決JSONL項目、3つの明示マップ、静的索引CLIを残し、`match_kind: version_suffix`、`kb_resolved_at`、`source_type`、`current_presence_proven` を追加した。静的スナップショットは日付と現行存在を証明しない旨を出力する。`derive_kb_hints` は配線前の互換で残した。

検査対象の公開経路は `buildPublishedIndex`。既存公開カードの索引全体を止めないため、強制せず `audit-published-kb-refs` の報告モードを追加した。既存カード・`knowledge/cards/` は編集していない。

### 検証結果

- 対象 Python テスト（照合・別枠検索・契約同期）: **119 passed**。
- 指定の全 Python 単体テスト: **1564 passed / 4 skipped / 4 failed / 208 errors**。失敗例の `test_law_retrieval_uses_managed_search_and_law_kb_only` は、指定 `TEST_SITE` の botocore が `managedSearchConfiguration` を知らず `vectorSearchConfiguration` を必須とするサービスモデル不整合。AWSには接続していない。
- フロント契約テスト: `yaml` が未導入で起動不能。`npm ci --offline` と yaml 単体のオフライン導入を試したが、npm cache に依存パッケージがなく取得できなかった。ネットワーク接続・依存取得はしていない。
- 変更した JavaScript の `node --check` と `git diff --check`: 成功。
- `lambda/rag/rag-function/knowhow_retrieval.py`: UTF-8 text、LF。元ファイルの CRLF 変換なし。

### コミット

コミットは未作成。`git commit` は共有worktreeのGit管理領域 `/Users/user/Desktop/EleKnowledge-AI/.git/worktrees/EleKnowledge-AI-kb-pinned/` に `index.lock` を作成しようとして、書込み権限で拒否された。管理領域は指定作業ディレクトリ外のため変更していない。変更は現在の作業ツリーに残る。

### 未実装・判断事項

実カード115枚の改版、人が選ぶ7件、AWS一覧取得の実行、索引時のKB現存確認、`app.py`・調査ジョブへの配線、取扱機種スコープ後処理、検索トレース `knowhow_pinned` は未実施。`catalog_matched` を内容確認済みにしない。公開強制は既存カード改版後に別途接続する。
