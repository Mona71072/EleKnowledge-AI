---
status: draft
last-verified: 2026-11-19
related-code: infrastructure/sam/phase2-template.yaml, lambda/rag/rag-function/app.py
---

# 決定記録: 共有 KB の NextGen への切り替え（2026-11-19）

> **状態:** dev は切り替え済み（2026-11-19 18:57 JST、itai の判断で実施）。本書は mona の確認待ち
> **後継関係:** [decisions-2026-08-26-kb-selection.md](./decisions-2026-08-26-kb-selection.md)（`VQV81CNYU4` 採用）の後継。旧 KB は資料が 0 件になったため戻せない
> **コード・IaC:** テンプレートの既定値とコメントだけを直す（実装 PR は別。下記 §7）。アプリの処理は変えていない

---

## 1. 決定

| 項目 | 内容 |
|---|---|
| 使う KB | **`Y8CYI3385E`**（generative-ai-use-cases-jpinstd-nextgen）。OpenSearch Serverless NextGen |
| 使わない KB | `VQV81CNYU4`（データソースが全て削除され、検索が 0 件） |
| 種類の選択 | NextGen を続けて使う。Managed Knowledge Base へは移らない（§5） |
| 次の改善候補 | 通常モードでのリランクの常時利用（§5。別途判断） |

## 2. 経緯（CloudTrail と Lambda のログで確認）

| 時刻（JST） | 出来事 |
|---|---|
| 2026-11-19 午前 | MAI-Box 側（AIプロ）から依頼: OCU の常時課金を減らすため NextGen へ移行する。ELE-Knowledge の KB も作り直してほしい |
| 15:04 | MAI-Box 側が NextGen のコレクショングループ `genu-instd-nextgen` を作成（OCU の上限 4、下限 0） |
| 15:40 | 同じく KB `Y8CYI3385E` とデータソース 2 つを作成。16:26 に取り込み完了 |
| 16:57〜16:58 | 同じく旧 KB `VQV81CNYU4` のデータソース 3 つを削除（`KHPV3CNKOU` / `A0XLFVSX3P` / `7NJIOJDD0Z`）。削除で索引も消え、**ELE-Knowledge の検索が 0 件になった** |
| 17:53〜17:54 | 一般利用者 1 名が 1 つの会話で 3 問質問し、3 問とも「該当なし」が返った（`rag-dev` の呼び出しはこの 3 件のみ） |
| 18:57 | itai が `EleKnowledge-dev-phase2` を `Y8CYI3385E` へ切り替え（§4） |

ELE-Knowledge 側への事前の連絡はなかった。dev の検索は 16:58〜18:57 の約 2 時間止まっていた。

## 3. 新しい KB の中身（実測）

| 項目 | `Y8CYI3385E` | 旧 `VQV81CNYU4` |
|---|---|---|
| 資料 | KB バケット `docs/`（3,727 件を索引、失敗 14 件） | 同じ（3,725 件前後、失敗 14 件） |
| その他のデータソース | fmp バケット `docs/`（用語辞書 2 件、metadata なし） | quick-start（fmp）と web-crawler（GenU の説明文書） |
| 分割・埋め込み | 既定の分割、Titan Text Embeddings v2（1024 次元） | 同じ |
| ベクトルの保存先 | NextGen（使わない時間は OCU 0） | Classic（OCU が常時かかる） |

- 資料の範囲は変わらない。fmp の用語辞書は `category` を持たないため、アプリのカテゴリ許可リスト（`ALLOWED_CATEGORY_VALUES`）で検索対象から外れる。web-crawler の文書は無くなったが、これも元から許可リストで外していた。したがって**業務スコープの変更には当たらない**
- 失敗 14 件は旧 KB と同じ理由（暗号化 PDF、50MB 超、文字のないスキャン）

## 4. 切り替えの方法と確認

- `EleKnowledge-dev-phase2` に、テンプレートは変えずパラメータ `KnowledgeBaseId` だけを変える変更セット `kb-switch-y8cyi3385e` を適用した。変わったのは `rag-dev` の環境変数 `KNOWLEDGE_BASE_ID`、IAM の KB 権限、SSM パラメータの 3 つ。置き換えられたリソースはない
- `rag-dev` を直接呼び出して 2 問確認した（機種指定なし／AXIEZ 指定）。どちらも回答が返り、引用 10 件、約 14 秒。確認用の会話が `chatlogs-dev` に残る（利用者 ID `ops-check-kb-switch-20261119`）
- **待ち時間:** 10 分間使われないと止まり、次の最初の検索は 11.7 秒かかった（以降 1.7 秒）。MAI-Box 側の説明（+10 秒）とおおむね同じ。通常回答の 90 パーセンタイルは約 15 秒なので、最初の 1 問は 29 秒の上限に近づく

## 5. 比較評価（28 問、手元実行）

同じ質問 28 問を、通常モードの現行設定（20 件・1 資料 4 件・3,000 字）で走らせ、Sonnet 5 で一対比較した（順番を入れ替えて 2 回一致したときだけ勝ち）。

**評価のぶれ:** NextGen を同じ設定で 2 回走らせて比べると 7 勝 1 敗 20 分だった。この評価では差が 6 問程度までは誤差とみなす。

| 構成 | 旧 KB との比較（勝/負/分） | NextGen との比較（勝/負/分） | 合計時間 中央値 / 90 パーセンタイル |
|---|---|---|---|
| 旧 KB（11/19 昼に測定） | ― | ― | 11.7 / 14.4 秒 |
| NextGen | 1 / 10 / 17 | ―（再実行で 7 / 1 / 20） | 11.5 / 15.1 秒 |
| NextGen + Rerank | 3 / 7 / 18 | 8 / 1 / 19 | 12.2 / 16.3 秒 |
| Managed KB | 5 / 6 / 17 | 11 / 4 / 13 | 12.1 / 16.3 秒 |
| Managed KB + Rerank | 5 / 8 / 15 | 10 / 7 / 11 | 12.8 / 16.7 秒 |

- **NextGen は精度を落としていない。** 旧 KB との差は誤差の範囲（負けた中に引用資料が全く同じ問題がある）
- **Managed KB は引く資料が大きく変わる**（旧 KB と同じ資料は 2 割弱）が、勝ち負けは誤差の範囲
- **Rerank** は NextGen に対して 8 勝 1 敗。誤差をわずかに超える程度で、時間は約 1 秒増える
- 判定は「役に立つか」で、正しさは見ていない（正解の付いた問題がない）

### Managed KB を選ばない理由（試作 `HURYTPIJNS` で実測）

| 項目 | 内容 |
|---|---|
| 精度 | 上の表のとおり、誤差の範囲 |
| 取り込み | 3 時間 47 分（NextGen・Classic は約 40 分）。図を 1 枚ずつ解析するため |
| アプリの修正 | 検索指定が別形式（`managedSearchConfiguration`、HYBRID の明示指定なし）。`stringContains` は使えない。`listContains` は文字列 1 つの項目に当たらない（`model_type` の文字列型 1,146 件が機種指定で落ちる）。論理演算の入れ子は 2 段まで。資料の場所・チャンク ID・ページ番号が別の名前（`_source_uri`（https・URL エンコード）/ `_chunk_id` / `_excerpt_page_number`） |
| リランク | 独自の埋め込みモデル（Titan v2）を使うと、付属のリランクは使えない |
| 費用 | 元資料 3.54GB で約 $18/月（米国の単価） |
| 良い点 | 取り込みの失敗がほぼない（暗号化 PDF・スキャン PDF も入る）。止まった後の待ち時間がない |

## 6. 費用

- 10 月の OpenSearch Serverless の費用は $621（検索 OCU $497、取り込み OCU $124）。同じアカウントの Classic コレクションが共有する最低料金で、ELE-Knowledge だけの費用ではない
- Classic の最低料金は、同じ鍵を使う Classic コレクションが全て無くなるまで残る。ELE-Knowledge の試作 KB `JIHTPTBMSR`（Classic）も対象なので、評価が済んだら消す

## 7. 関連する変更

- 実装 PR: `phase2-template.yaml` の `KnowledgeBaseId` 既定値を `Y8CYI3385E` に、説明とコメントを実態に合わせる（デプロイ不要。dev は既に切り替え済み）
- [aws-migration-runbook.md](./aws-migration-runbook.md) と [kb-change-requests.md](./kb-change-requests.md) の KB ID の記述に、本決定への注記を足した
- 当時の検証記録（`verification-2026-08-26-*` など）は履歴として書き換えない

## 8. 残っていること

- 試作 KB `EleKnowledge-mkb-trial`（Managed、`HURYTPIJNS`）と `EleKnowledge-hkb-trial`（Classic、`JIHTPTBMSR`）の後片付け（itai が判断）
- 通常モードのリランク常時利用の判断（29 秒の上限との兼ね合い。[decisions-2026-09-24-rag-two-modes.md](./decisions-2026-09-24-rag-two-modes.md) の通常モードの時間予算）
- 共有 KB を変えるときの事前連絡の取り決め（今回は事前の連絡がなく、約 2 時間止まった）
