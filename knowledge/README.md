# 知識地図（AI向け）

人が一覧として読む完成資料ではなく、工技先輩が **統合済みMarkdown → 出典（Lists / OneNote / KB）** へ辿るためのレイヤー構成。カード更新時は **保存スナップショット** と必ず突合する（[CONTRACT.md](./CONTRACT.md)／[decisions](../docs/decisions-2026-10-19-knowledge-evidence-sources.md)）。

| ディレクトリ | 役割 | 回答に使うか |
| --- | --- | --- |
| `source-snapshots/` | Lists・OneNoteの取得時点（不変） | 一般利用者向け検索対象外 |
| `drafts/` | Vault由来の写し棚（630件級） | 照合・編集用（**出典ではない**） |
| `cards/` | テーマ別の統合ノウハウ（入口 [cards/INDEX.md](./cards/INDEX.md)） | **第一探索** |
| `registry/` | ID・版・カード↔原記録の機械可読対応 | 照合・逆引き |
| `queues/repair/` | frontmatter不正など、回答から隔離 | 使わない |
| `validation/` | ナビゲーション・更新循環の確認記録 | 運用 |

※ `develop` では `source-snapshots/`・`drafts/`・`validation/`・`queues/` の実体を追跡しない（`.gitignore` 済み）。オフライン処理（`scripts/knowledge/`）はローカルに置いた写しを読む。既存の OneNote 照合資料の保管先は下記のとおり。

契約の正本: [CONTRACT.md](./CONTRACT.md)  
機種・制御方式・Vault 棚: [registry/APPLICABILITY-TAXONOMY.md](./registry/APPLICABILITY-TAXONOMY.md)  
出典3種・照合手順: [docs/decisions-2026-10-19-knowledge-evidence-sources.md](../docs/decisions-2026-10-19-knowledge-evidence-sources.md)  
カード共通: [cards/_SOURCE-LEGEND.md](./cards/_SOURCE-LEGEND.md)  
Wave 突合記録: validation/snapshot-crosswalk-wave1-2.md（リポジトリ外で管理）  
保全方針（2026-10-19）: [PRESERVATION-2026-10-19.md](./PRESERVATION-2026-10-19.md)

**KB:** 資料番号 → カタログ索引 → PDF 本文確認 → カード要約（[KB-REF-WORKFLOW.md](./KB-REF-WORKFLOW.md)）。Wave 突合表: validation/kb-ref-status-wave1-2.md（リポジトリ外で管理）。RAG アプリ連携は後続 PR。

## OneNoteの保管先と参照方法

- `develop` の [OneNote参照索引](./registry/onenote-jump-index.jsonl) と [カード別の参照表](./registry/card-onenote-jumps.jsonl) を、カードの出典を照合するときに使う。
- OneNote の写し1,039件と照合記録82本は、非公開リポジトリの保管版（タグ `archive/onenote-2026-11-20`、コミット `c304cbd7`）に置く。写しは `knowledge/source-snapshots/onenote/`、照合記録は同じ版の `knowledge/source-snapshots/RECONCILE-WAVE*.md` にある。[保管版](https://github.com/yukiworkspace/EleKnowledge-AI/tree/archive/onenote-2026-11-20/knowledge/source-snapshots)
- 保管版はタグで残すので、`mona` ブランチを付け替えたり消したりしても届く。取り出すときは `git fetch origin tag archive/onenote-2026-11-20` のあと、`git show archive/onenote-2026-11-20:knowledge/source-snapshots/onenote/<snapshot_file>` で読む。
- 索引の `snapshot_file` は、保管版の `knowledge/source-snapshots/onenote/` にある写しのファイル名。参照時はそのファイルの `onenote_id` と索引を照合する。ライブの OneNote リンクは検証していない。写しと照合記録は出典確認に使い、一般利用者向けの検索対象は従来のカードと索引で管理する。

保管方針の合意は [#240](https://github.com/yukiworkspace/EleKnowledge-AI/pull/240) と [#195の引き継ぎ](https://github.com/yukiworkspace/EleKnowledge-AI/pull/195#issuecomment-7180968801) を参照。
