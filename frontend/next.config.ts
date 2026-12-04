import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 静的エクスポート設定（Amplifyの静的ホスティング対応）
  output: "export",
  
  // React 19との互換性設定
  reactStrictMode: true,

  // AI 開発ツールから `next dev` を起動した時に、Next.js が frontend/AGENTS.md を
  // 自動で作るのを止める。AI ルールの正本はリポジトリルートの AGENTS.md だけ。
  agentRules: false,
};

export default nextConfig;
