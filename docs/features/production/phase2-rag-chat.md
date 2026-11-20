---
status: production
phase: 2
last-verified: 2026-04-24
related-code: frontend/src/app/, lambda/rag/, lambda/chat/
---

# Phase 2: RAGチャット機能（2ヶ月）

> [!WARNING]
> **本書の「Knowledge Base設定」「メタデータスキーマ」「RAG処理フロー」「プロンプトテンプレート」
> および `SearchFilters` / `SourceDocument` の定義は、現在の実装と乖離している**（2026-07-17 確認、2026-07-29 再確認）。
> 記載の `KB_ELEKNOWLEDGE_001` / `eleknowledge-documents` / Titan Embeddings G1、および
> `documentType` / `product` / `model` というメタデータキーは**いずれも実在しない**。
> 実態は Phase 2 で既存 KB `DF9XUCSPDM` を再利用する構成に変わっている。
>
> **正となる情報（本書を正本にしない）:**
> - API 契約: [`docs/api/rag.md`](../../api/rag.md) / [`docs/api/chat.md`](../../api/chat.md)
> - 聞き返し・頁候補・本命優先: [`docs/impl-log-2026-07-29-clarify-and-page.md`](../../impl-log-2026-07-29-clarify-and-page.md)
> - データモデル（chatlogs）: [`docs/data-model.md`](../../data-model.md)
> - コード↔docs 運用: [`docs/ops-ai-driven-dev.md`](../../ops-ai-driven-dev.md)
>
> 本書の全面改訂は RAG 仕様の見直し時に別途行う。現行の `responseType` / `pageCandidates` /
> 失敗一覧（`/admin/failures`）などは**ここには書かない**（上記正本を見る）。

> 本ドキュメントは [spec.md](../../../spec.md) §3.2 から切り出された Phase 2 の機能仕様です。
> 全体索引は [spec.md](../../../spec.md) を参照してください。

## RAGチャット画面

**主要機能:**
- リアルタイムチャット
- チャット履歴表示
- セッション管理
- 引用文書表示
- 文書ダウンロード
- フィードバック機能（👍👎）
- メタデータフィルター検索

**UI構成:**
```
┌─────────────────────────────────────────────────────────┐
│ 📚 RAGチャット                    👤 user@example.com  │
├──────────┬──────────────────────────────────────────────┤
│ サイドバー │ メインチャット画面                           │
│          │                                             │
│ 💬 新規   │ 🤖 EleKnowledgeへようこそ！               │
│          │    技術資料を検索して質問にお答えします       │
│ 📚 履歴   │                                             │
│ session1 │ 👤 ユーザー: ○○の配線方法は？               │
│ session2 │                                             │
│ session3 │ 🤖 AI: ○○の配線方法は以下の通りです...      │
│          │    📄 配線マニュアルv2.pdf                   │
│ 🔍 検索   │    📄 技術仕様書.pdf                         │
│ フィルター │    👍 👎                                    │
│          │                                             │
│           │ 💬 質問を入力... [送信]                     │
│           │                                             │
└──────────┴──────────────────────────────────────────────┘
```

**機能詳細:**

### チャットインターフェース
```typescript
interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  citations?: string[];
  sourceDocuments?: SourceDocument[];
  feedback?: 'good' | 'bad' | null;
}

interface SourceDocument {
  documentName: string;
  sourceUri: string;
  documentType: string;
  product: string;
  model: string;
}
```

### セッション管理
```typescript
interface ChatSession {
  sessionId: string;
  title: string;
  createdAt: string;
  lastMessageTime: string;
  messageCount: number;
  messages: ChatMessage[];
}
```

### メタデータフィルター
```typescript
interface SearchFilters {
  documentType?: 'manual' | 'policy' | 'report' | 'specification';
  product?: string;
  model?: string;
  category?: string;
}
```

## Knowledge Base設定

**構成:**
- **Knowledge Base ID:** KB_ELEKNOWLEDGE_001
- **Embedding Model:** Amazon Titan Embeddings G1
- **Vector Database:** OpenSearch Serverless
- **データソース:** S3バケット (eleknowledge-documents)

**ドキュメント構造:**
```
s3://eleknowledge-documents/
├── C-manual/
├── D-manual/
├── EA-manual/
├── GM/
├── Installation-Notebooks/
├── Installation-Standards/
├── S-manual
└── yellow-book
```

**メタデータスキーマ:**
```json
{
  "metadataAttributes": {
    "title": {
      "value": {
        "type": "STRING",
        "stringValue": "三菱エレベーター AXIEZ-LINKs P形"
      },
      "includeForEmbedding": true
    },
    "document": {
      "value": {
        "type": "STRING",
        "stringValue": "C資料"
      },
      "includeForEmbedding": true
    },
    "product": {
      "value": {
        "type": "STRING",
        "stringValue": "エレベーター"
      },
      "includeForEmbedding": true
    },
    "model": {
      "value": {
        "type": "STRING",
        "stringValue": "KE-LG"
      },
      "includeForEmbedding": true
    },
    "control-system": {
      "value": {
        "type": "STRING",
        "stringValue": "VFGLF"
      },
      "includeForEmbedding": true
    },
    "keywords": {
      "value": {
        "type": "STRING_LIST",
        "stringListValue": [
          "AXIEZ-LINKs",
          "P形",
          "据付場用図",
          "機械部分",
          "標準図",
          "巻上機",
          "調速機",
          "非常止め",
          "ガイドシュー",
          "ドア装置",
          "釣合オモリ",
          "レール",
          "緩衝器",
          "ロープ掛け"
        ]
      },
      "includeForEmbedding": true
    },
    "description": {
      "value": {
        "type": "STRING",
        "stringValue": "AXIEZ-LINKs P形エレベーター（KE-LG/KE-LGM：P7～15）のVFGLF方式における据付場用標準図の機種別表。機械部分の据付調整に必要な図面番号と仕様を網羅した技術資料。"
      },
      "includeForEmbedding": true
    }
  }
}
```

## RAG処理フロー

> 最終検証: 2026-11-18 — コード照合（手順 5 の選別件数・字数・合計上限のみ。他の手順は未検証）

**処理ステップ:**
```
1. ユーザー質問入力
   ↓
2. 入力検証・サニタイゼーション
   ↓
3. セッション管理
   ├─ 新規セッション: タイトル生成
   └─ 既存セッション: 履歴取得
   ↓
4. メタデータフィルター適用
   ↓
5. Knowledge Base検索（ベクトル検索）
   ├─ 30 件を取得し、生成に渡すのは最大 20 件（1 資料 4 件・1 件 3,000 字まで。AI に渡す本文の合計は 20,000 字までで、超える分は順位の低いものから外し、境目の 1 件は残り字数まで切り詰める。環境変数 RAG_NORMAL_SELECT_LIMIT / RAG_NORMAL_MAX_CHUNKS_PER_DOC / RAG_CHUNK_MAX_CHARS / RAG_NORMAL_REFERENCE_MAX_TOTAL_CHARS で変更可。2026-11-13 C1 採用、合計上限は 2026-11-18 追加）。この上限は通常モードの検索経路にかけ、29 秒の壁がないじっくり（深掘り・研究）の経路には掛けない。じっくりを develop に入れるときは、この選別を通るなら、そこで外す。KB の分割（チャンクの長さ）を変えるときは、この上限を見直す（階層チャンクの試算では評価 28 問すべてが 2 万字を超えた）。API の mode=spec は normal に正規化されるため、この上限は spec 指定にも掛かる。法令モードは対象外。
   ↓
6. Claude 4による回答生成
   ├─ プロンプト: システム指示 + 検索結果 + 履歴 + 質問
   ├─ Temperature: 0.3（安定性重視）
   └─ Max tokens: 4096
   ↓
7. 引用情報抽出
   ├─ 文書名
   ├─ 文書URI
   ↓
8. DynamoDB保存
   ├─ ユーザーメッセージ
   └─ AIメッセージ（引用付き）
   ↓
9. フロントエンド表示
   ├─ 回答テキスト
   ├─ 引用文書リスト
   ├─ ダウンロードボタン
   └─ フィードバックボタン
```

**プロンプトテンプレート:**
```
System Prompt:
あなたはEleKnowledge-AIの技術サポートアシスタントです。
電気設備・機械設備に関する専門知識を持ち、以下の資料を参照して正確に回答します。

【参照資料】
$search_results$

【チャット履歴】
$chat_history$

【回答ルール】
1. 必ず参照資料に基づいて回答する
2. 引用元の文書名を明記する
3. 不明な点は推測せず「資料に記載がありません」と答える
4. 安全に関わる情報は特に正確性を重視する
5. 技術用語は正確に使用する

ユーザーの質問: $user_query$
```

## 運用監視

> 最終検証: 2026-11-20 — 監視テンプレート（`infrastructure/sam/monitoring-template.yaml` の `KbZeroHit*`）と手順 §5.8 の照合。デプロイ後の動作は未確認

KB 0 件アラームあり（1 件で警告・2 件でインシデント、期間 1 日、全モード）。手順は ops-runbook §5.8
