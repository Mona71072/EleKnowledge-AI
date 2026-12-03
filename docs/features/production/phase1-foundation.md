---
status: production
phase: 1
last-verified: 2026-08-21
related-code: frontend/src/app/, lambda/auth/
---

# Phase 1: 基盤整備（2ヶ月）【完成】

> 本ドキュメントは [spec.md](../../../spec.md) §3.1 から切り出された Phase 1 の機能仕様です。
> 全体索引は [spec.md](../../../spec.md) を参照してください。

## 認証システム【完成】

> 最終検証: 2026-12-03 — 認証切れの案内の 1 行だけ。画面のコード（`frontend/src/lib/login-redirect.mjs`・`frontend/src/app/login/page.tsx`）と単体テスト、手元の画面で確認。ほかの行は再検証していない

**Phase 1実装機能:**
- ✅ ユーザー登録（サインアップ）※メール確認完了後は自動ログインしてホーム画面へ遷移（同一ブラウザセッション内のみ。別タブ・リロード後はログイン画面へ）
- ✅ ログイン・ログアウト ※チャットの利用中に認証が切れた時（API の 401・トークンが取れない時）は、ログイン画面へ移り「ログインの有効期限が切れました。再度ログインしてください。」と表示する（`/login?next=…&reason=expired`）。自分でログアウトした時・初めて開いた時は表示しない。ログイン後は元の画面へ戻る
- ✅ パスワードリセット
- ✅ MFA（多要素認証）※オプション

**将来的な拡張（Phase 4以降）:**
- SAML 2.0統合（社内IdP連携）
- OIDC統合（Google Workspace等）
- Cognito Identity Providerとして統合

**技術実装:**
```typescript
// AWS Cognito統合
import { Auth } from 'aws-amplify';

// サインアップ
const signUp = async (email: string, password: string) => {
  await Auth.signUp({
    username: email,
    password,
    attributes: {
      email
    }
  });
};

// ログイン
const signIn = async (email: string, password: string) => {
  const user = await Auth.signIn(email, password);
  return user;
};
```

**セキュリティ要件:**
- パスワード: 8文字以上、大文字・小文字・数字・記号必須
- セッション有効期限: 24時間
- 失敗回数制限: 5回でアカウントロック（15分）

**トークン管理:**
- **Access Token:** 1時間（短命）
- **Refresh Token:** 24時間（セッション有効期限と一致）
- **ID Token:** 1時間
- **自動リフレッシュ:** 有効期限5分前に自動更新
- **トークン保存:** localStorage（開発環境）/ httpOnly Cookie（本番推奨）

**CORS設定:**
```typescript
// API Gateway CORS設定
{
  "allowedOrigins": [
    "https://eleknowledge.amplifyapp.com",
    "http://localhost:3000" // 開発環境のみ
  ],
  "allowedMethods": ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  "allowedHeaders": ["Content-Type", "Authorization"],
  "allowCredentials": true,
  "maxAge": 3600
}
```

## ホーム画面【完成】

> 最終検証: 2026-11-23 — 下の「UI構成」の図と「画面遷移」を `frontend/src/app/page.tsx` と照合し、今の画面に合わせて描き直した（PR #247。トラブルシューティングのカードを外し、Phase 1 完成時の図にあった「品質書類チェック」のカードを消し、「法令チャット」「はじめての方へ」「運営からのお知らせ」を足した。2026-11-25 に、質問の入力欄・質問例・メンテナンスの告知の帯を図に足した）。「機能」の箇条書きのうち、開発モード・インフォモーダル・レスポンシブは照合していない。

**機能:**
- ✅ ログイン後のランディングページ
- ✅ 主要機能への導線（トラブルシューティングの入口は 2026-11 に外した。画面のコード・API・AWS のリソースは残してあり、URL を直接開けば管理者は開ける。再開は別に決める）
- ✅ ユーザー情報表示
- ✅ 開発モード（認証スキップ機能）搭載
- ✅ インフォモーダル機能（Knowledge Base説明、質問例表示）
- ✅ レスポンシブデザイン対応

**UI構成:**
```
┌─────────────────────────────────────────────┐
│  （メンテナンスの告知の帯）※3                │
├─────────────────────────────────────────────┤
│  EleKnowledge   [ホーム|管理]※1   👤 氏名    │
│                               [ログアウト]  │
├─────────────────────────────────────────────┤
│  （あいさつと案内）                          │
│  [ 質問の入力欄               ] [質問する →] │
│  質問例: (例1) (例2) …  ← 押すとチャットへ   │
│                                             │
│  機能                                       │
│  ┌───────────────────┐ ┌──────────────────┐ │
│  │ 💬 RAGチャット     │ │ 📄 法令チャット※2 │ │
│  │    ✓ 利用可能      │ │    プレリリース   │ │
│  │ [今すぐ開く →]     │ │ [法令を調べる →]  │ │
│  └───────────────────┘ └──────────────────┘ │
│                                             │
│  ▸ はじめての方へ — 使い方ガイド（折りたたみ）│
│                                             │
│  運営からのお知らせ                          │
│                                             │
└─────────────────────────────────────────────┘
※1 管理者だけに出る
※2 `NEXT_PUBLIC_LAW_RAG_ENABLED` が有効な環境だけに出る
※3 有効なメンテナンスの告知がある時だけ、ヘッダーの上に出る
```

**画面遷移:**
```
ログイン → ホーム画面
         ├─ RAGチャット画面（/chat）
         ├─ 法令チャット画面（/chat?mode=law。※2 の環境だけ）
         └─ 管理画面（管理者だけ）
```

- トラブルシューティングの画面（`/troubleshooting`）は、ホームからの入口を 2026-11 に外した（PR #247）。画面のコードは残してあり、URL を直接開けば管理者は開ける。
- 「品質書類チェック」は Phase 1 完成時の図に「開発中」として載っていたが、今のホームにカードは無い。

## IP制限設定

**AWS Amplify WAF v2統合機能（2024年追加）:**

2024年にAmplifyがWAF直接統合機能を追加したため、CloudFront経由の追加設定は不要です。

**実装手順:**
1. Amplifyコンソール → App settings → Access control
2. WAF ACLを作成・アタッチ
3. IPセットルールで社内IPを許可

**許可IPリスト:**
```bash
x.x.x.0/32    # 社内ネットワーク（20人同時接続想定）
```

**WAFルール設定:**

| 優先度 | ルール名 | タイプ | 設定内容 |
|-------|---------|--------|---------|
| 1 | IP許可リスト | IP Set | x.x.x.0/32のみ許可 |
| 2 | レート制限（IP） | Rate-based | 500 req/5min/IP |
| 3 | レート制限（全体） | Rate-based | 2000 req/5min |
| 4 | SQLインジェクション | Managed Rule | AWS-AWSManagedRulesSQLiRuleSet |
| 5 | 共通攻撃防御 | Managed Rule | AWS-AWSManagedRulesCommonRuleSet |

**コスト:**
- WAF基本料金: $5/月
- ルール単価: $1/月 × 5ルール = $5/月
- リクエスト単価: $0.60/100万リクエスト
- **月間想定:** 約$11/月（2万リクエスト想定）

**監視:**
- CloudWatch Logsでブロックログ記録
- ブロック回数が閾値超過時にアラート通知
