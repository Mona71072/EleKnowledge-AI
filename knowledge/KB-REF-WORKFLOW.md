# KB 資料確認 → カードへ要約する手順

Lists / OneNote 突合の後、共有 KB（Bedrock データソース）上の PDF を確認し、カードの統合回答を根拠付きで更新する。

## 一覧と照合記録

| 種類 | 場所・意味 |
| --- | --- |
| 現行KBの存在確認 | S3 データソース内の `.metadata.json` 全ページから取得した `metadataAttributes.filename` |
| 静的一覧 | `knowledge/registry/kb-document-index.jsonl`（2026-08-26 の静的スナップショット。現行存在の証明に使わない） |
| 資料番号 → ファイル突合 | `knowledge/registry/kb-ref-resolution.jsonl`（生成物） |
| Wave 突合表 | `knowledge/validation/kb-ref-status-wave1-2.md` |

静的スナップショットの category は当時の分類情報である。照合結果には `source_type: static_snapshot`、`catalog_as_of`、`current_presence_proven: false` を記録し、現行KBに存在すると扱わない。

## 照合規則

`resolve_one` は完全一致、版記号だけ異なる候補、その他の前方一致の順で照合する。完全一致を優先し、版違いは `J` → `B` → `E` の順で優先する。`-_` と `_B` を認識し、最優先の同順位候補が複数なら `catalog_ambiguous` とする。未知の版記号、追補、枝番、別番号を含む前方一致は、候補が一つでも自動採用しない。候補が無い場合だけ `not_in_catalog` とする。一覧が空なら `ValueError` にし、不存在判定をしない。

既存の `document_number` / `kb_verify_status` / `match_kind` / `kb_filename` 等の出力項目は維持し、`kb_resolved_at`（YYYY-MM-DD）を追加する。

## KB一覧取得

`fetch_s3_kb_filenames(s3_client, bucket=..., prefix=...)` は引数で受けた S3 クライアントから一覧の全ページを取得し、各 `.metadata.json` の JSON と `metadataAttributes.filename` を検証する。結果は `complete`、`count`、`prefix`、`fetched_at`、`source_type` を持つ。ページ欠落、途中失敗、不正 JSON、filename 欠落、空一覧は `IncompleteKbListingError` となり、`not_in_catalog` 判定に使わない。AWS呼出はこの実装作業では行っていない。

従来コマンドの `knowledge/registry/kb-document-index.jsonl` 経路は静的スナップショットとして残す。

```bash
python3 scripts/knowledge/build_kb_document_index.py
python3 scripts/knowledge/resolve_kb_refs.py
```

## `kb_verify_status` と公開条件

| 値 | 意味 |
| --- | --- |
| `pending` | 資料名または番号を記録したが照合未完了 |
| `catalog_matched` | filename が照合できた（本文未読） |
| `catalog_ambiguous` | 候補があり、人が選ぶ必要がある |
| `not_in_catalog` | 照合一覧に候補がない。静的一覧の場合はそのスナップショット時点の意味 |
| `content_reviewed` | KB/PDFを開き、該当節を読み要約をカードに反映済み |

`catalog_matched` はファイル名の照合だけであり、`content_reviewed` に自動昇格させない。`kb_resolved_at` は名前の照合日であって本文確認日ではない。

下書きでは `pending` / `catalog_ambiguous` を許す。公開版の `status: approved` として検証する場合は、これらが1件でもあれば公開を止める。`catalog_matched` / `content_reviewed` は `kb_filename` 必須、`not_in_catalog` は `kb_filename` 空とする。`filename_in_catalog` / `not_reviewed` は契約外のため拒否する。

現行公開カードには `pending` が残るため、強制ゲートは接続していない。既存カードを変えずに違反一覧を出すには次を使う。

```bash
node scripts/knowledge/build-senpai-index.mjs audit-published-kb-refs <snapshotDir>
```

このコマンドは `report_only` のメタデータ監査であり、カードや索引を変更しない。強制ゲートは既存カード改版後に接続する。

## カードへの記録

`source_refs` の `kb_document` には `document_number`、照合後の `kb_filename` / `kb_category`、`kb_verify_status`、`kb_resolved_at` を記録する。本文の要約・locator は資料を読んだ後にだけ記録する。`not_in_catalog` でも元の業務番号は出典として残す。

## 今回の実装境界

索引への KB 現存確認、実カード115枚の改版、人が選ぶ7件、AWS実行、`app.py` と調査ジョブへの別枠検索配線は未実施。検索トレースの `knowhow_pinned` は itai 側の別PRで扱う。
