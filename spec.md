# 📘 EleKnowledge-AI システム仕様書

## プロジェクト情報

**プロジェクト名:** EleKnowledge
**バージョン:** 1.2.0
**最終更新日:** 2026-11-16
**作成者:** Development Team
**ステータス:** Phase 1 / 2 の開発環境 stack は `UPDATE_COMPLETE`（機能仕様書と利用者向け E2E は再検証中）・Phase 3 は開発中（AWS リソースあり、利用者向け E2E 未確認）

---

## 1. システム概要

### 1.1 プロジェクト目的

EleKnowledgeは、昇降機に関する知識を集約し、AIを活用して以下の業務を支援するシステムです：

- 📚 **RAGチャット**: 技術資料・マニュアルの検索と質問応答
- 🔧 **トラブルシューティング**: 現場トラブルの原因分析と対処方法の提案
- ✅ **品質書類チェック**: 技評写真の自動判定と品質管理

### 1.2 対象ユーザー

- 現場代理人
- 品質管理担当者

### 1.3 システム特徴

- ✅ 社内ネットワーク限定アクセス（IP制限）
- ✅ Amazon Bedrock を使った RAG 応答（使用モデルは環境設定に従う）
- 🟡 トラブルシューティング（開発中。AWS リソースの存在は提供確認を意味しない。2026-11 にホームの入口を外した。画面・API・AWS のリソースは残してあり、再開は別に決める）
- ✅ セキュアなAWS環境での運用

---

## 2. ドキュメントマップ

> 仕様詳細はトピック別ドキュメントに分割しています。本ファイルは索引として機能します。

### 🟢 開発環境でリソース稼働を確認した機能

| 機能 | 現行契約・状態 | 文書 |
|------|--------------|------|
| Phase 1: 認証・基盤 | AWS stack を確認。機能仕様書は全面再検証中 | [認証 API](docs/api/auth.md) ／ [Phase 1 機能仕様（再検証中）](docs/features/production/phase1-foundation.md) |
| Phase 2: RAG・チャット | AWS stack と開発環境のモデル設定を確認。API 文書を契約の参照先とし、機能仕様書は現行正本にしない | [RAG API](docs/api/rag.md) ／ [チャット API](docs/api/chat.md) ／ [Phase 2 機能仕様（再検証中）](docs/features/production/phase2-rag-chat.md) |

### 🟡 開発中の機能（Phase 3）

> 最終検証: 2026-10-23 — 製品用語・基礎知識の索引行だけを#200最新回答へ整合。他行は再検証していない。

| 機能 | 仕様 | 補足資料 |
|------|------|---------|
| トラブルシューティング | [docs/features/development/phase3-troubleshooting-spec.md](docs/features/development/phase3-troubleshooting-spec.md) | AWS リソースは存在するが利用者向け E2E 未確認。既存の[処理シーケンス](docs/features/production/troubleshooting-sequence.md)は現行との照合が必要。PoC 設計: [docs/agent-spec.md](docs/agent-spec.md) ／ [実装ガイド](docs/features/development/phase3-troubleshooting-implementation-guide.md) |
| 品質書類チェック（Claude 4 Vision） | [docs/features/development/phase3-quality-check-spec.md](docs/features/development/phase3-quality-check-spec.md) | 開発仕様のみ。実装・E2E は未確認。 |
| 法令チャット（developプレリリース） | [法令RAG設計](docs/features/development/legal-rag-design.md) ／ [法令API補足](docs/api/legal-chat.md) | Amplify job 64でdevelopへ公開反映済み。法令カードと法令画面への遷移を実確認。itai配信版の実アカウント操作はユーザー確認済み。対象はdev全ユーザー、実費は今後確認。[対象一覧](docs/features/development/legal-rag-target-laws.md) ／ [公開・受入手順](docs/legal-chat-prerelease.md) ／ [確認記録](docs/verification-2026-10-09-legal-chat-prerelease.md) |
| RAG の 2 モード化（通常モード＋じっくりモード。設計段階） | [設計（§1〜§10 合意済み。§11 一本化・根拠保持・先輩チャットの役割の改訂案は確認待ち。第 1 版の実装は `itai` ブランチのみで develop 未統合）](docs/design-2026-09-24-rag-two-modes.md) | 決定: [docs/decisions-2026-09-24-rag-two-modes.md](docs/decisions-2026-09-24-rag-two-modes.md) ／ 調査: [docs/survey-2026-09-24-agentic-rag.md](docs/survey-2026-09-24-agentic-rag.md) ／ [KB 修正依頼台帳](docs/kb-change-requests.md)（資料の移管・復元 2026-11-13: [決定記録](docs/decisions-2026-11-13-kb-document-migration.md)／KB の NextGen 切替 2026-11-19: [決定記録](docs/decisions-2026-11-19-kb-nextgen-switch.md)／質問からの機種の読み取り 2026-11-25: [決定記録（共同確認中）](docs/decisions-2026-11-25-model-from-question.md)） |
| 利用者画面・管理者画面の完成イメージ（設計案・未合意） | [docs/design-2026-11-17-target-experience.md](docs/design-2026-11-17-target-experience.md) | 経緯: [AI による診断と提言の記録](docs/review-2026-11-17-consulting-session.md)。共同確認前の提案で、実装・デプロイの承認ではない。 |
| 通常モードの回答のストリーミング（設計案・未合意。`itai` 環境で試行） | [docs/design-2026-11-20-rag-streaming.md](docs/design-2026-11-20-rag-streaming.md) | 画面の見本: [design-2026-11-20-rag-streaming-mock.html](docs/design-2026-11-20-rag-streaming-mock.html)。決定案: [D17・D18](docs/decisions-2026-09-24-rag-two-modes.md) |
| Know-how Knowledge Layer（設計段階・未確定） | [docs/design-2026-10-01-knowhow-flywheel.md](docs/design-2026-10-01-knowhow-flywheel.md) | 調査: [docs/survey-2026-10-01-knowhow-flywheel.md](docs/survey-2026-10-01-knowhow-flywheel.md) |
| 製品用語・基礎知識のAI共有（開発中・実装受入前） | [初期構想](docs/concept-2026-10-21-product-domain-knowledge.md) ／ [ノウハウ設計](docs/design-2026-10-01-knowhow-flywheel.md) | 決定: 2026-11-05からブレーキ（BK）系1単元の試行を開始し、開発中の内容確認・承認者と読者はmona・itaiのみ。公開版は版ごと無期限、草案は60日保持（暫定）。Git→S3切替はitaiが担当し、1単元試行後・運用開始直前に全カードを移行（暫定。運用開始日は未定）。Git側に承認記録がないため引継ぎせず、試行単元は二段階承認を新規実施。共通知識実装は#195に含めず別PR。管理者識別はCognito `admin`＋認可表の分野制約、停止はadmin全員（暫定）。AWS共有環境・KB取込・両AIの本番参照は未受入。 |
| ノウハウ・用語の作成と管理・承認の見直し（設計・mona 確認待ち） | [docs/design-2026-11-11-knowledge-governance.md](docs/design-2026-11-11-knowledge-governance.md) | 正本を S3 に統一（時期は運用が回ってから。当面は Git が正本で、S3 へは Git から作った release を置くだけ。2026-11-20 に見直し、§4.11）、確信度・資格制・双方向の結び付け、AI 支援エディタ、語彙ファイルからのコード生成。実装計画は §6（WP1〜WP9）。PR #200 との優先は確認待ち |
| 知識マップ（項目台帳・カードの関係・生成物。設計・mona 確認待ち） | [docs/design-2026-11-12-knowledge-map.md](docs/design-2026-11-12-knowledge-map.md) | 役割・範囲・ルール、関係の種類 8 つ、段階 0（質問の種類の測定）〜5 の作り方。親は上の管理設計 |
| 社内のエージェントとの連携と資料カード（構想・未合意） | [docs/concept-2026-12-14-agent-federation-and-material-cards.md](docs/concept-2026-12-14-agent-federation-and-material-cards.md) | 連携先から取れる資料は Ele-Knowledge 側で準備せず、資料カード（付加メタデータ）と工事部門向けの機能に注力する方針の案。連携先の仕様は未確認。関連: 知識マップ（上の行） |
| KB根拠の照合と別枠検索（PR #212 合意範囲） | [実装状態・未実装](docs/features/development/kb-reference-resolution.md) ／ [根拠の契約](knowledge/CONTRACT.md) ／ [照合手順](knowledge/KB-REF-WORKFLOW.md) | 合成の純粋処理と既存公開カードの違反報告まで。AWS取得・実カード改版・公開強制・検索配線は未実施。 |

### 📖 利用者向け案内

| 文書 | 状態 |
| --- | --- |
| [利用者マニュアル](docs/user-manual/eleknowledge-user-manual.html) | 法令チャットを追加した第2版。クリックできる目次と末尾の改訂履歴を掲載。撮影元は管理者用文書で管理し、利用者本文に開発ブランチ名を記載しない。通常チャットの既存画像は過去の例 |
| [管理者向け確認表](docs/user-manual/admin-verification-sheet.md) | 法令チャットの反映・実アカウント確認と配布判定を管理 |

### 🔧 運用・改善・評価

> 最終検証: 2026-10-20 — SAMデプロイ引継ぎ手順の索引リンクを追加・確認。他の運用項目やAWS現況の再検証は含まない。

| 項目 | 現在の状態 | 参照先 |
|------|------------|--------|
| SAM デプロイ引継ぎ | mona向けの説明用ドラフト。コマンド構文と記録・設定を照合。AWS実行は未実施 | [SAMデプロイ手順・よくあるミスと対策](docs/sam-deploy-handoff.md) |
| AWS リソース・運用 | 2026-09-30 開発環境の読み取り専用スナップショット。IaC との差・未確認項目を含む | [AWS Resource Map](docs/aws-resource-map.md) ／ [運用ランブック](docs/ops-runbook.md) ／ [文書整備状況の確認記録](docs/verification-2026-09-30-current-state.md) |
| コスト配分タグ | 2026-10-15に3キーを104リソースへ付与・再読取確認。管理部門での有効化・請求への反映は未確認 | [タグ運用](docs/ops-cost-allocation-tags.md) ／ [リソース別台帳](docs/cost-allocation-resource-register.md) |
| 日次 KPI v2 | 設計。AWS の毎時ルールは確認したが、現在の aggregator は日次 UTC 集計 | [KPI v2 設計](docs/design-2026-09-10-metrics-v2.md) |
| 検索トレース | 設計・実装前 | [検索トレース設計](docs/design-2026-09-10-retrieval-trace.md) |
| ノウハウのヒントの別枠検索 | 設計（mona の確認待ち）。カード根拠の KB ファイル名の解決を含む | [ノウハウのヒントを別枠の検索にする](docs/design-2026-11-13-knowhow-pinned-retrieval.md) |
| RAG 検索評価 | v2 候補はラベル確認前。正解資料・ページ確定前に採点しない | [評価セット v2](docs/eval-2026-09-25-golden-set-v2.md) ／ [評価運用の注意](docs/decisions-2026-07-29-layer1-eval-ops.md) |
| 業務スコープの決定記録（共同確認待ち） | 記録なしで動く絞り込みの追認案（未決。確認者・期限などは未記入）。先輩チャットの機種別除外は再提案（ドラフト） | [追認案](docs/decisions-2026-11-19-scope-retroactive-review.md) ／ [機種別除外](docs/decisions-2026-10-20-senpai-model-filter-axiez.md) |
| KB のメタデータの直し候補（まとまったら KB 所有部門へ一度に依頼） | 一覧をためている段階。依頼の時期は mona と itai が判断 | [直し候補の一覧](docs/kb-metadata-fix-candidates.md) |

### 📐 アーキテクチャ

| ドキュメント | 内容 |
|------------|------|
| [docs/architecture/overview.md](docs/architecture/overview.md) | システム全体図 |
| [docs/architecture/components.md](docs/architecture/components.md) | コンポーネント構成 |

### 📚 横断的仕様

| ドキュメント | 内容 |
|------------|------|
| [docs/tech-stack.md](docs/tech-stack.md) | 技術スタック（フロント / バックエンド / AI/ML / インフラ） |
| [docs/security.md](docs/security.md) | セキュリティ（認証・暗号化・ネットワーク・入力検証） |
| [docs/data-model.md](docs/data-model.md) | データモデル（DynamoDB / S3 / ライフサイクル） |

### 🔌 API仕様

| ドキュメント | 内容 |
|------------|------|
| [docs/api/auth.md](docs/api/auth.md) | 認証API |
| [docs/api/rag.md](docs/api/rag.md) | RAG処理API |
| [docs/api/rag-research.md](docs/api/rag-research.md) | じっくり調べる（調査ジョブ）API（開発中・既定オフ。コードは管理者だけに開く作り。共有 dev は未配備で、調査のスタックと利用対象は別に決める） |
| [docs/api/chat.md](docs/api/chat.md) | チャット管理API |
| [docs/api/troubleshooting.md](docs/api/troubleshooting.md) | トラブルシューティングAPI（Phase 3 / 開発中） |
| [docs/api/common.md](docs/api/common.md) | 共通仕様（エラーハンドリング・スロットリング） |

### 🚀 デプロイ

| ドキュメント | 内容 |
|------------|------|
| [docs/deployment.md](docs/deployment.md) | リージョン戦略・環境構成・CI/CD・IaC・コスト試算 |
