# scripts/metrics

metrics テーブルの日次行を読んで、#218 の「定着」の件数を数える読み取り専用スクリプトの置き場所です。
出力は件数だけで、利用者 ID・メール・名前は出しません。

## 社内 PC での手順

前提:

- 社内ネットワーク / VPN に接続している（社内ネットワーク外からは AWS に届きません）
- AWS CLI と boto3 が入っている（`pip install boto3`）
- AWS SSO にログインする（プロファイル名は各自のものを使い、共有文書には書かない）

```bash
aws sso login --profile <自分のプロファイル>
python3 scripts/metrics/count_retention.py --env dev --profile <自分のプロファイル>
```

既定では初回利用日が 2026-09-10 以降、対象は全期間の利用者（開発者 = admin グループを除く）、窓は 14 日です。

### 基準値の数え直し

既存の基準値（docs/decisions-2026-11-12-issue-focus.md §9.1: 9/10〜11/12、開発者除くユニーク 32 人、2 日以上 11 人）と照合します。

```bash
python3 scripts/metrics/count_retention.py --env dev --profile <自分のプロファイル> \
  --cohort-from 2026-09-10 --cohort-to 2026-11-12
```

旧定義の「2 日以上」の値が 11 / 32 付近になるかを見ます。metrics-dev の userIds には、一部の発話を拾えていない既知の差があるため、完全には一致しないことがあります。

### 配備後の判定

配備日から 6 週間の初回利用者を対象に、#218 の判定を出します。判定は、窓（14 日）が終わった人の中の定着の割合で行います（50% 以上 → 閉じる候補、35% 以上 → 継続、35% 未満 → 未達、窓が終わった人が 20 人未満 → 判定保留）。20 人のときは 10 人・7 人が境界です。

```bash
python3 scripts/metrics/count_retention.py --env dev --profile <自分のプロファイル> \
  --cohort-from <配備日> --cohort-to <配備日+6週> --judge
```

「判定できない人数」が 0 でないときは、窓が終わるまで結果が動くことがあります。

### 主なオプション

| オプション | 既定 | 内容 |
| --- | --- | --- |
| `--env` | dev | テーブル `metrics-<env>` を読む |
| `--profile` | （既定の認証情報） | AWS プロファイル |
| `--region` | ap-northeast-1 | リージョン |
| `--history-start` | 2026-09-10 | 初回利用日を決めるために読む最初の日 |
| `--cohort-from` / `--cohort-to` | 履歴開始 / 今日 | 初回利用日がこの期間の人を対象にする |
| `--window-days` | 14 | 定着を見る日数 |
| `--user-pool-id` | CloudFormation の Export から引く | 直接指定する場合だけ使う |
| `--no-exclude-admin` | 除外する | 開発者を含める |
| `--judge` | なし | #218 の判定を表示する |
| `--json` | なし | 件数を JSON で出す（ID は含まない） |

## 出力の扱い

- 出力は件数と日付だけです。Issue に貼ってよいのは件数だけです。
- 利用者 ID（Cognito の sub）や個人情報は出力もログも含みません。
- 認証切れ・権限不足・社内ネットワーク外の失敗は、日本語の案内（`aws sso login` / 社内ネットワーク・VPN）で終了コード 1 になります。スタックトレースは出ません。

## Claude / Codex に頼むときの一言

「#218 の定着を数えて」と頼めば、このスクリプトを使って件数だけを報告します。
