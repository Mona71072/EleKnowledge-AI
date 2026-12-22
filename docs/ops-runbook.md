---
status: draft
last-verified: 2026-09-10
related-code: infrastructure/sam/monitoring-template.yaml, infrastructure/sam/chat-archive-template.yaml, infrastructure/sam/phase2-template.yaml, scripts/ops/set_log_retention.py, lambda/rag/rag-function/app.py, lambda/rag/rag-function/model_profile.py, lambda/metrics/aggregator/app.py
---

# 運用ランブック（試行運用 2026-09-10〜）

正本の経緯は issue #86（監視・改善ループの棚卸し）。本書は「アラームが鳴ったら何を見るか」「毎日何を見るか」「戻すときどうするか」を 1 枚にまとめたもの。設計判断そのものは issue のコメントを参照する。

## 0. 開発環境の確認スナップショット

> 最終検証: 2026-09-30 — AWS CLI 読み取り専用確認（CloudFormation / CloudWatch / SNS / EventBridge / DynamoDB / WAF。通知到達・機能 E2E は未確認）

この節は確認日時点の開発環境の観測記録であり、恒久的な保証ではない。監視スタックには 27 アラームと 6 件の保存クエリがあり、別スタックのアーカイブ失敗アラームを含む EleKnowledge アラーム 28 件はすべて `OK`、アクション有効だった。監視 SNS のメール購読 2 件は確認済みだが、メール到達試験はしていない。AWS Budget 通知も存在したが、IaC 定義外であり通知到達は未確認。

`origin/develop` の `monitoring-template.yaml` は 26 アラーム・クエリ定義 3 件、`announcements-monitoring-template.yaml` は日次集計ルールのみを定義する。AWS では毎時ルールも有効だったが、現行 aggregator は event の `date` がなければ前日の UTC 日付を集計する。毎時ルールの存在を時間単位 KPI の実装・更新とみなさない。`metrics-dev` の DynamoDB TTL は無効だった。

EleKnowledge の WAF ログ配信・WAF アラーム・専用通知 SNS は確認できなかった。テンプレートに定義されているリソースも、環境で確認できるまでは運用手順として利用しない。

## 0.1 AWS 現況スナップショット（2026-10-19）

> 最終検証: 2026-10-19 — AWS CLI 読み取り専用確認（東京リージョンのCloudFormation、Lambda、Amplify、Resource Groups Tagging API。機能E2E・通知到達・Amplifyの最新ビルドは未確認）

| 確認対象 | 観測結果 |
|---|---|
| Phase 1 / Phase 2 / troubleshooting / monitoring / security-WAF / announcements-monitoring / chat-archive | CloudFormationスタックはいずれも `UPDATE_COMPLETE`。最終更新はスタックにより2026-08-26〜2026-10-14。 |
| Bedrock KB関連スタック | `eleknowledge-law-kb-dev` は `UPDATE_COMPLETE`（2026-10-02）。移行台帳のPhase 1〜3一覧には含まれていない。 |
| Legal RAGスタック | `eleknowledge-legal-rag-dev` は `ROLLBACK_COMPLETE`（2026-10-01）。稼働中として扱わない。 |
| RAGモデル | Phase 2のCloudFormationパラメータは `global.anthropic.claude-sonnet-5`。本節の照会時点では§7.1の記載と一致。 |
| Lambdaランタイム | EleKnowledgeのアプリ関数はPython 3.13。アカウント内の他システム関数は対象外。 |
| Amplify | `Ele-Knowledge-dev` のWEBアプリを確認。最新ビルド・配信コミットは確認していない。 |
| タグ | `Project=EleKnowledge` の108件すべてに旧 `Env` が残存。うち99件に3つの `gyoumu012` キーがそれぞれ存在。SAMからタグ定義を外しても、既存リソースのタグは消えない。 |

この照会は読み取り専用で、東京リージョンと当時の認証プロファイルに限定する。スタック状態は機能の正常性を保証しない。ユーザー操作、メール通知到達、WAFの実遮断、Bedrock呼び出し、Amplify最新ビルドは別途確認が必要。既存の `Env` タグを一括削除する変更は行っていない。

## 1. 体制と通知

> 最終検証: 2026-10-05 — 2026-09-30 の AWS 読み取り専用観測記録と develop の監視テンプレートを照合（「件名の読み方」の復旧メールの行だけ 2026-12-03 に監視テンプレートと照合）

| 項目 | 内容 |
|---|---|
| 体制 | 2 人（itai / morimoto）。当番・エスカレーションは置かない。通知は 2 人に届き、気づいた方が見る |
| 通知経路 | CloudWatch アラーム → SNS `eleknowledge-alerts-dev` → メール 2 件 |
| 件名の読み方 | `ALARM: "EleKnowledge-dev-P1-rag-api-5xx" in Asia Pacific (Tokyo)`。**P1 = 利用者影響あり・気づいたら即対応**、**P2 = 翌営業日でよい**。復旧時は `OK:` で始まる同名メール（**P1 だけ**。P2 は復旧のメールを送らないので、復旧はアラーム一覧で見る。§1.1） |
| 購読の有効化 | SNS の購読は受信者が「AWS Notification - Subscription Confirmation」のリンクを押すまで無効（3 日で失効）。新しい受信者を足したら必ず押してもらう |
| 通知先の変更 | 監視スタックを `AlertEmailPrimary` / `AlertEmailSecondary` を変えて再デプロイ（アドレスはリポジトリに書かない） |
| AWS Budget 通知 | 2026-09-30 の開発環境では設定を確認。現在の監視 SAM テンプレート管理外であり、通知到達・閾値は未確認。変更前に AWS Budgets 側を確認する |

## 1.1 通知の量を抑える決まり（2026-12-03）

> 最終検証: 2026-12-03 — 共有 dev の 30 日（2026-11-04〜12-03）のアラームの履歴と `rag_request` 行（時刻・`latencyMs` だけ）で再現。監視テンプレートの変更は未デプロイ

- **P2 は復旧（OK）を通知しない。** 監視スタックの P2 と、WAF スタックの `P2-waf-per-user-rate-limit` に当てる（WAF の `waf-blocked-requests-P1` は WAF 用の別トピックへ ALARM だけを送る、以前からの形）。30 日の通知 134 通のうち 67 通が復旧で、P2 の復旧 33 通のうち 32 通は遅延の P2 だった。P2 は翌営業日に見るので、復旧はアラーム一覧で分かれば足りる。P1 は復旧も通知する（いつ収まったかが対応の判断に要る）
- **遅延の p90 は 1 件の遅い回答で鳴らさない。** 15 分に 1〜2 件しか質問が無いと p90 は最大値と同じになり、間が空いた後の 1 問目（KB 検索 14〜17 秒）だけで鳴っていた。p90 のアラームは「5 分ごとの p90 がしきい値を超えた 5 分が、直近 1 時間に 3 つ以上」で鳴らす（同期・ストリーミングとも）。窓は 5 分の区切りに揃えた直近 12 区切り（`EvaluationWindow: WallClockWindow`）で、1 時間より前の超過は数えない。そのぶん、区切りが終わってから評価に入るので、鳴るのは 3 つ目の遅い質問から最大 5 分ほど遅れる
- **単発の遅さを知らせるアラームは置かない。** 実際の失敗（API Gateway の 29 秒を超えた 504）は `P1-rag-api-5xx` が鳴る
- 単体テスト `tests/unit/test_monitoring_alarm_notifications.py` が、名前の P1 / P2・通知の付け方・p90 の条件を確かめる。新しいアラームを足す時もこの決まりに合わせる

30 日の再現（同期の回答。質問 171 件・中央 12.6 秒・20 秒超 34 件・29 秒超 8 件）:

| 案 | 30 日で鳴った回数 | 通知（ALARM＋OK） | 遅い状態が続いた 2 回（1 時間に 20 秒超 3 件以上）を捕まえたか |
|---|---|---|---|
| 今まで: p90 15 分 > 20 秒 | 30（履歴では 29） | 60 | 2 / 2 |
| 今まで: 最大 5 分 > 25 秒 | 24（履歴でも 24） | 48 | 2 / 2 |
| p90 1 時間 > 20 秒 | 23 | 46 | 2 / 2 |
| p90 15 分 > 25 秒（しきい値だけ上げる） | 22 | 44 | 2 / 2 |
| p90 15 分 > 20 秒 かつ 件数 5 件以上 | 2 | 4 | 1 / 2 |
| p90 1 日 > 20 秒 かつ 件数 5 件以上 | 5 | 10 | 1 / 2 |
| 1 時間（時刻で区切る）に 25 秒超 2 件以上 | 2 | 4 | 1 / 2 |
| 1 日に 20 秒超 3 件以上 | 4 | 8 | 2 / 2 |
| **採用: 5 分ごとの p90 > 20 秒 の 5 分が直近 1 時間に 3 つ以上（P2・復旧の通知なし）** | **2** | **2** | **2 / 2** |

- 既定のスライドの窓は、区切りが欠けていると評価の範囲より前の実データも使うので、1 時間より前の超過も数えることがある（CloudWatch の文書「Configuring how CloudWatch alarms treat missing data」）。そのため壁時計の窓（`WallClockWindow`。文書「Alarm evaluation window」）にした。壁時計の窓は揃えた区切りの分だけを取り、前のデータを足さない。再現の計算はもともと揃えた 12 区切りで数えており、30 日で 2 回のまま。合成の例（遅い質問 3 件が 75 分に散らばる）では、壁時計は鳴らず、スライドで前の 6 区切りまで使うと鳴る
- 参考: スライドの窓のままの場合を、評価の幅を広げて近似すると、75 分・90 分で 2 回、2 時間で 4 回
- 件数で足切りする案は、質問が少ない dev では遅い状態が続いた回を逃した。時刻で区切る 1 時間は、続いた回が区切りをまたぐと逃した
- 1 日で数える案は、11/19 の KB 切替の後の「遅い日が続く」状態（11/20 から）も拾えるが、1 日の途中まで鳴らない
- 失敗（504）: 30 日に `P1-rag-api-5xx` は 9 回鳴り、9 回とも `latencyMs` が 27 秒以上の質問と同じ時刻。`latencyMs` が 27〜28 秒でも 504 になっており、25 秒の予告は 2〜3 秒しか先行しない。29 秒超の行のうち 2 件（11/19・11/23）は 5XX が出ていない（API Gateway を通らない試験の呼び出しかどうかは未確認）
- ストリーミング（`rag-stream-dev`）: 30 日の実行は 6 回。全文の p90 が 2 回・最初の文字の p90 が 1 回鳴り、どれも 1 件の回答によるもの（12/03 13:45 は 1 件で 2 本が同時に鳴った）。新しい条件ではどれも鳴らない
- 再現の近似: 区切りは UTC の 5 分に揃え、データの無い区切りは超えていない扱い（`notBreaching`）。p90 は件数の 90% 目の値（9 件以下なら最大値）。今までの形の再現（30 回・24 回）は実際の履歴（29 回・24 回）とほぼ一致した

## 2. アラーム一覧と最初に見る場所

> 最終検証: 2026-10-05 — 2026-09-30 の AWS 読み取り専用観測記録と develop の監視テンプレートを照合（rag の遅延・ストリーミングの p90 の行だけ 2026-12-03 に監視テンプレートと照合。WAF の 2 行だけ 2026-12-19 に `security-waf-template.yaml` と照合し、区分の名前は共有 dev の CloudWatch の時系列で確認。`P1-research-worker-failures` の行の「受付で起動が拒否された時は届かない」だけ 2026-12-16 に `research_api.py` と `research-template.yaml` と照合）

| アラーム名（`EleKnowledge-dev-` 以下） | 意味 | 最初に見る場所 | 典型的な原因と対処 |
|---|---|---|---|
| **P1-rag-api-5xx** | RAG API が 5XX を返した | Logs Insights 保存クエリ `EleKnowledge/dev/rag-error-lines` | Bedrock スロットル / KB 障害 / DynamoDB 障害。ログの AWS エラーコードで切り分け。Bedrock 側なら [AWS Health](https://health.aws.amazon.com/) も確認 |
| **P1-chat-api-5xx** | 履歴・フィードバック API が 5XX | 保存クエリ `chat-error-lines` | DynamoDB 障害が主。チャット本文は RAG API なので、履歴一覧だけ壊れている状態 |
| **P1-auth-api-5xx** | ログイン系が 5XX | API Gateway 実行ログ `API-Gateway-Execution-Logs_mqsyka1v9j/dev` | Cognito 障害。利用者は全員ログインできない |
| **P1-app-api-5xx** / **P1-troubleshooting-api-5xx** | お知らせ・メトリクス / トラブルシューティング API が 5XX | 各 Lambda のログ | 業務影響は限定的（お知らせが出ない、管理画面が開かない） |
| **P1-rag-throttles** / **P1-rag-stream-throttles**（未デプロイ） / **P1-chat-throttles** / **P1-login-throttles** | Lambda 同時実行の上限 | CloudWatch Lambda メトリクス `ConcurrentExecutions` | 同時利用が想定（20 人）を超えた。アカウントの同時実行上限を確認 |
| **P1-rag-error-lines** / **P1-chat-error-lines** | Lambda ログにエラー行（500 を return する設計のため Lambda Errors には乗らない）。`P1-rag-error-lines` は、ストリームの関数（`rag-stream`）のログのエラー行も数える（2026-12-09 に追加。未デプロイ） | 同上の保存クエリ（`rag-error-lines` は `rag` と `rag-stream` の両方のログを読む。`@log` の列で、どちらの関数の行かが分かる） | 同期の関数（`rag`）の行なら、5XX アラームと同時に鳴るのが普通。ストリームの関数（`rag-stream`）の行は、応答が始まった後の失敗だと HTTP は 200 のままなので 5XX アラームは鳴らない（回答が失われた時に数えるのは `P1-rag-stream-answer-lost`。§5.9）。回答が失われたかは、通知がそろったかではなく、エラー行と同じ `requestId` の `rag_request` 行の `statusCode` が 500 以上かで見る（先に鳴ったままのアラームからは、新しい通知が出ない）。200 なら、回答は返せていて補助の処理だけが失敗している。`requestId` で照らせるのは、`requestId` を持つ行（`rag_error` などの JSON の行）だけ。`[rag] …` の形の行には `requestId` が無く、その行だけでは、どの回答のことかも回答が失われたかも判定できない（時刻は、調べる範囲を絞るのに使うだけにする。同じ時刻の別の回答の行と取り違えない）。ストリーミングの回答が失われたかは、`rag-stream` の `rag_request` 行に `streamed: true` で `statusCode` が 500 以上の行があるかで見る（`P1-rag-stream-answer-lost` が数える行。関数が制限時間で切れた時は `rag_request` 行そのものが出ないので、`P1-rag-stream-errors` と `REPORT` 行の `Status: timeout` も見る。§5.9） |
| **P2-warning-kb-zero-hit**（未デプロイ・監視スタック） | 検索の not_found（KB 検索 0 件を含む、全モード）が 1 日に 1 件以上 | rag の `rag_request` 行（`responseType`・`mode`）。手順は §5.8 | 早期警告。KB の切替・同期の状態を §5.8 の順で確認 |
| **P1-kb-zero-hit**（未デプロイ・監視スタック） | 同じ not_found が 1 日に 2 件以上 | 同上。保存クエリ `rag-error-lines` も見る | KB の切替・同期失敗・Retrieve 権限。§5.8 の順で確認 |
| **P1-rag-stream-answer-lost** / **P1-rag-stream-errors**（未デプロイ・監視スタック） | ストリーミング回答が途中で失敗し、保存されなかった（API Gateway では 200 に見える） | `/aws/lambda/rag-stream-dev` の `rag_request` 行。手順は §5.9 | Bedrock の失敗か、関数の制限時間（120 秒）。利用者の画面には「回答を最後まで受け取れませんでした」と出ている |
| **P1-rag-stream-duration-max**（未デプロイ・監視スタック） | 1 回のストリーミング回答が 100 秒超（制限時間 120 秒の手前） | 同上（`latencyMs`）。§5.9 | Bedrock / KB の遅延。超えると回答が切れる |
| P2-rag-stream-duration-p90 / P2-rag-stream-first-text-p90 | 5 分ごとの p90 で、全文までが 20 秒超 / 最初の文字までが 10 秒超の 5 分が、直近 1 時間に 3 つ以上（2026-12-03 に変更。未デプロイ）。1 件の遅い回答では鳴らない。全文の p90 は通常モード（`mode=normal`）の回答だけを数え、法令のストリームは数えない（§5.9.1） | 同上（`latencyMs`・`firstDeltaMs`）。全文の p90 は保存クエリ `rag-stream-latency`。§5.9 | 遅延の傾向。単発なら様子見。間が空いた後の 1 問目は KB 検索が 14〜17 秒かかる |
| **P1-chat-archive-errors** / **archive failure notification** | 会話ログの S3 アーカイブが失敗し、再試行後の完全な呼出し記録がS3へ保存された | §5.5 の復旧手順 | S3 障害か権限。**24 時間以内に対処**（Stream の保持期限） |
| P2-rag-api-4xx-spike / chat / auth | 5 分に 4XX が 30 件超 | API Gateway 実行ログ | 許可リスト外 IP からの 403 か、トークン失効の 401 が大半。§5.1 |
| P2-rag-duration-p90（2026-11-24 に計算の元を、2026-12-03 に鳴る条件を変更。未デプロイ） | 同期の回答の遅い状態が続いている: 5 分ごとの p90 が 20 秒を超えた 5 分が、直近 1 時間に 3 つ以上。質問の 1 行（`rag_request` の `latencyMs`。200 と 500 以上）から計算する。1 件の遅い質問では鳴らない | 保存クエリ `rag-request-latency`（アラームと同じ行を遅い順に出す）、Bedrock メトリクス `InvocationLatency`（ModelId = 使用中プロファイル） | Bedrock / KB の遅延が続いている。実際に 504 になった時は `P1-rag-api-5xx` が鳴る。続くなら代替モデル切替（§7）を検討 |
| （外した）P1-rag-duration-max → P2-rag-duration-max | 1 回の同期の回答が 25 秒超。2026-12-03 に外した（1 件ごとに鳴り、p90 と 2 本そろって鳴っていた。§1.1） | 当時の遅い行は保存クエリ `rag-slow-requests` | 配備するとアラームは消える。アラームの履歴は、消した後も保持期間の中なら名前を指定して読める（`aws cloudwatch describe-alarm-history --alarm-name EleKnowledge-dev-P1-rag-duration-max`。文書「DescribeAlarmHistory」: 削除したアラームの履歴も保持される）。コンソールのアラーム一覧からは見えなくなる |
| P2-metrics-aggregator-errors / P2-metrics-schedule-failed | 日次・毎時集計の失敗 | `/aws/lambda/metrics-aggregator-dev` | 管理画面の数字が止まる。翌日 02:00 の再実行で埋まるか、手動再実行（`{"date": "YYYY-MM-DD"}` で invoke） |
| **P1-research-worker-failures**（未配備・#295） | OnFailure 失敗記録の新規到着（起動が受け付けられた後の未処理例外・タイムアウトなど、5 分に 1 件以上。受付で起動が拒否された時は届かず、`P1-research-api-5xx`） | `AWS/SQS` `NumberOfMessagesSent`（調査失敗キュー） | §5.10。処理済みの失敗や状態回収の通知ではない |
| **P1-research-worker-delivery-failures**（未配備・#295） | Lambda が失敗記録を SQS へ送れない（5 分に 1 件以上） | `AWS/Lambda` `DestinationDeliveryFailures`（調査ワーカー） | §5.10。失敗記録の配信先・権限を確認 |
| P2-announcements-publisher-errors | 予約公開の昇格失敗 | `/aws/lambda/announcements-publisher-dev` | 予約した告知が「予約」のまま。read 側は期限到来分を表示するので利用者影響は小さい |
| P2-chatlogs-read/write-throttle / P2-sessions-write-throttle | DynamoDB スロットル | DynamoDB コンソールのメトリクス | オンデマンドのため通常は起きない。起きたら急激な負荷 |
| **P1-cognito-email-errors** | Cognito のサインアップ・再送・再設定が上限 / 配信失敗 / スロットルで失敗（CloudTrail 経由） | SNS 本文（API 名・エラーコード・本文） | §5.6 |
| P2-cognito-signups-40 / **P1-cognito-signups-45・50** | その日のサインアップ数が 40 / 45 / 50 に到達（メール 50 通/日の接近） | Cognito ユーザー一覧（作成日） | §5.6。40 で受付停止の告知を検討 |
| **waf-blocked-requests-P1**（WAF 用の別トピックから届く） | WAF が、許可リストに無い接続元からのリクエストを 5 分に 20 件以上止めた（403） | `AWS/WAFV2` の `BlockedRequests`（`Rule`=`EleKnowledgeBlockOutsideAllowedIPs`）と、S3 の WAF ログ（止めた分だけ。2026-12-19 から） | §5.1。社内ネットワーク / VPN の外からの利用か、外部からのアクセス。接続元の IP を WAF ログで確かめる |
| P2-waf-per-user-rate-limit | WAF が、利用者ごとの回数の上限で 429 を返した（5 分に 1 件以上。API ごとの上限と全体の合計のどれか） | `AWS/WAFV2` の `BlockedRequests`（`Rule` ごと）と、S3 の WAF ログの `terminatingRuleId` | 画面の不具合（確認の繰り返し）か、通常の使い方で上限に届いたか。後者なら上限（`security-waf-template.yaml` の `PerUserLimit*`）を上げる。WAF のログとサンプルではトークンを伏せる設定（WebACL のデータ保護）なので、誰かは WAF からは分からない |

「INSUFFICIENT_DATA」は「その 5 分間にデータが無かった」だけで異常ではない（データ欠損は正常扱いの設定）。

## 3. 見る場所

> 最終検証: 2026-10-05 — 2026-09-30 の AWS 読み取り専用観測記録と develop の管理画面・監視設定を照合

| 目的 | 場所 |
|---|---|
| アラーム状態の一覧 | CloudWatch → アラーム → 名前で `EleKnowledge-dev-` を検索 |
| エラーログ | CloudWatch Logs Insights → 保存クエリ `EleKnowledge/dev/rag-error-lines` / `chat-error-lines` / `rag-slow-requests` |
| 利用状況・いいね率・not_found | 管理画面 `/admin/dashboard`。現行 aggregator は前日 UTC の日次データを作る。AWS で毎時 EventBridge ルールは確認したが、時間別・当日 KPI の更新は確認していない。 |
| 失敗した回答・要望 | 管理画面 `/admin/failures` |
| Bedrock の呼び出し・トークン・遅延 | CloudWatch → メトリクス → `AWS/Bedrock` → ModelId = `global.anthropic.claude-sonnet-5` |
| 会話ログの長期分析 | Athena ワークグループ `eleknowledge-analytics-dev`、テーブル `eleknowledge_analytics.chatlogs_archive`（`dt=` で日付パーティション） |
| 処理リージョン（global プロファイル） | CloudTrail の `InvokeModel` イベント → `additionalEventData.inferenceRegion` |

## 4. 初週の日次点検（任意・朝 5 分）

1. アラーム一覧に ALARM が無い
2. `/admin/dashboard` の「今日 / 今週」に前日の利用件数・いいね率が出ている（0 のままなら集計の障害）
3. `/admin/failures` の新着（👎・not_found）を眺め、明らかな検索ミスがあれば issue #86 に一言残す
4. Bedrock メトリクスで前日の呼び出し数がチャット件数と合っている
5. アーカイブ失敗通知が届いていないこと（届いた場合は §5.5 を完了するまで障害として扱う）

## 5. 切り分け手順

### 5.1 「使えない」「開けない」と言われたら

> 最終検証: 2026-10-05 — develop の WAF 定義と 2026-09-30 AWS 読み取り専用観測記録を照合（2 だけ 2026-12-20 に `security-waf-template.yaml` と照合し、共有 dev で 429 になることを実際に送って確認）
1. 接続元が社内ネットワーク / VPN か確認。許可リスト外の IP からは **API が 403**（WAF の IP 許可リスト）。画面は開くが質問すると失敗する、が典型
2. **403** は WAF の IP 許可リスト、**429** は利用者ごとの回数の上限を確認する。上限は API ごとの値と全体の合計があり、値の正は [security-waf-template.yaml](../infrastructure/sam/security-waf-template.yaml) のパラメータ（`PerUserLimit*`）。共有 dev には、WAF のログの S3 への配信（止めた分だけ）とアラーム 2 本（許可リストに無い接続元を止めた件数の `waf-blocked-requests-P1`、429 を返した時の `P2-waf-per-user-rate-limit`）が入っている（2026-12-19 に配備）。API ごとの上限と、アラームが値の入る時系列を見る直しは、2026-12-20 に共有 dev へ配備した（PR #362 の「配備の記録」）。上限ちょうどでは止まらない（WAF が止め始めるまでに遅れがある。1 秒に 1 回ずつ送った確認では、上限 10 回に対して、止まり始めたのは 26 回目と 31 回目だった）。どの上限で止めたかは、CloudWatch の `AWS/WAFV2` の `BlockedRequests`（`Rule` ごと）か、S3 の WAF ログの `terminatingRuleId` で分かる。
3. ログインして長時間経過していれば **401（トークン失効）**。再ログインで直る
4. どちらでもなければ 5XX アラームの有無を確認

### 5.2 回答が返らない・遅い

> 最終検証: 2026-12-03 — 監視テンプレートと、共有 dev の 30 日の実測（`rag_request` 行・アラームの履歴）を照合（§1.1）。1・2・5〜9 は 2026-11-24 の 14 日の照合のまま。アラームの変更は未デプロイ
>
> 最終検証: 2026-12-03 — 生成の時間切れの扱い（既定は期限なし）を app.py・telemetry.py・phase2-template.yaml・単体テスト（tests/unit/test_rag_generation_timeout.py・test_iam_function_permissions.py）と照合。未デプロイ（phase2 の SAM 反映後に有効）。実環境での発生は未確認

1. `P1-rag-api-5xx`（実際に失敗した）と、`P2-rag-duration-p90`（遅い状態が続いている）の状態
2. Bedrock メトリクス `InvocationLatency`（正常時 平均 9〜12 秒、Sonnet 5）
3. 同期の回答（`POST /rag/query`）の生成（通常・法令・先輩チャット）は、読み取りの時間切れ（`BEDROCK_READ_TIMEOUT` 25 秒）や Bedrock の `ModelTimeoutException` になっても、同じ生成をやり直さない。回答は保存せず、Lambda は **503**（`error: GenerationTimeout`、「回答の作成に時間がかかりすぎたため、中断しました。…もう一度お試しください。」）を返す。`P1-rag-error-lines` が鳴る。先輩チャットの画面は、この失敗の後も同じ相談で続けて質問できる（ノウハウの準備がまだの 503 `KnowledgeUnavailable` とは分けて扱う）
   - **既定は期限なし**（`GENERATION_DEADLINE_SECONDS` が未設定・0）。読み取りの期限は 25 秒のままで、検索などに時間を使っても短くしない。生成が 25 秒以内に返れば、受付から 29 秒を過ぎていても成功として保存する（利用者には API Gateway の 504 が返る。保存された回答は、会話を開き直すと読める。新しい会話の 1 問目だった時は、画面の一覧にまだその会話が無いので、ページを再読み込みしてから一覧で開く（保存が済む前に読み込むと一覧に出ないので、出なければ少し待ってもう一度読み込む）。画面が自動で読み直すのは PR #255 が入った後で、この直しには含まない）。時間切れが受付から 29 秒より前に起きれば利用者に 503 が届く。29 秒を過ぎてから起きた時は、利用者には先に 504 が返っており、回答は保存されないので、開き直しても見つからない。`P1-rag-api-5xx` はどちらでも鳴る（503 も 504 も API Gateway の 5XX）
   - rag のログで `{"event":"generation_timeout"}` の行を探す。`cause` は `read_timeout`（読み取りの時間切れ）・`model_timeout`（Bedrock の `ModelTimeoutException`）・`no_time_left`（期限つきの時だけ。検索などで期限を使い切り、生成を呼ばなかった）。`deadlineSet` は期限つきかどうか。`readTimeoutSeconds` はその回の読み取りの期限（期限なしは 25。期限つきは期限までの残りから接続の期限 2 秒と余裕 0.5 秒を引いた整数秒で、上限 25）。同じ `requestId` の `rag_error` は `statusCode=503`・`stage=generate`・`errorCode=GenerationTimeoutError`
   - スロットリング・一時的な 5xx・接続の失敗は、期限なしでは従来の SDK と同じ回数（最初を含め 5 回、`BEDROCK_MAX_ATTEMPTS`＋1）の中でやり直す。期限つきの時は、待った後の残りが `GENERATION_RETRY_MIN_REMAINING_SECONDS`（既定 10 秒）以上ある時だけ。やり直しは `generation_retry`、やめた時は `generation_retry_skipped`（`reason` は `throttle` / `transient`）。やり直しの行はエラー行のアラームを鳴らさない
   - 期限つきにする時（時間切れの 503 を、なるべく 29 秒の前に返したい時）は、phase2 の SAM のパラメータ `GenerationDeadlineSeconds`（既定 0 = 期限なし。指定できるのは 0 か 3.5〜28.5）で指定する。生成の呼び出しがこの時刻（受付からの秒）までに戻るように、読み取りの期限を短くする。短くするのは「応答を待つ 1 回ごと」の上限で、生成が終わる時刻や、503 が利用者に届く時刻を保証するものではない（クライアントの用意に時間がかかった時・応答が間を空けて分かれて届いた時・生成の前の処理だけで期限を過ぎた時は、この時刻を過ぎる）。受付からの秒なので、検索など生成の前の処理の時間を含む。小さい値では生成を一度も呼べず、`no_time_left` の 503 になる（下限の 3.5 は設定として受け付ける最小で、実用の値ではない。指定するなら 26〜28.5）。指定する時は、どの環境でも、`sam deploy` の `--parameter-overrides` に、そのスタックの今のパラメータ（`aws cloudformation describe-stacks`）のうち環境・モデル・KB の設定をそのまま併記し、`RagLogicVersion` は §8 のとおり反映するソースの SHA を指定したうえで、`GenerationDeadlineSeconds=28` のように足す（共有 dev なら `Environment=dev ProjectName=EleKnowledge RagLogicVersion=<SHA> GenerationDeadlineSeconds=28` に、§8 の残りの値を併記）。変更セットで環境名と参照先が変わっていないことを確かめてから実行する（`Environment=dev` を本番のスタックに渡さない）。期限つきにすると、今は成功している遅い回答がエラーになる（共有 dev の 11/19 以降の 66 件で、29 秒の 504 は 7 件なのに、期限 26 秒では 25〜26 件、28.5 秒でも 16〜18 件が間に合わない）
4. 生成の前の検索・保存が遅いなど、生成の時間切れ以外で 29 秒を超えた場合も、利用者には API Gateway の 504。連続するなら §7 の代替モデルへ切替
5. 2026-11-24 の見直し: 25 秒超えのアラームを P1 から P2 に変えた。14 日で質問 73 件のうち 25 秒超が 11 件（アラーム 11 回）、29 秒超が 3 件で、25 秒超えの多くは失敗に至っていないため。管理画面の「インシデント」は名前が `P1-` で始まるアラームを数えるので、25 秒超えは数えなくなる
6. p90 のアラームは、質問の 1 行から計算する（以前は Lambda の実行時間で、同じ関数で動く見出しの生成が混ざって低く出ていた）
7. p90 のアラームが見る数字は、環境ごとの名前空間 `EleKnowledge/<環境>/Rag`（dev なら `EleKnowledge/dev/Rag`）の `RequestLatencyMs`。ログから作る数字には次元が無いので、名前空間に環境を入れて dev と prd を分けている。配備の後は、通常チャットを 1 件送ってこの名前空間に値が入ることと、アラームがそこを見ていることを確かめる
8. アラームが数えた行そのものは、保存クエリ `EleKnowledge/<環境>/rag-request-latency` で見る（条件はアラームのフィルターと同じ: `rag_request` 行・経路 `/rag/query`・200 と 500 以上）。`rag-slow-requests` は Lambda の実行時間（見出し生成の実行も出る）、`slow-requests` は API Gateway の時間で、どちらもアラームとは別の数字
9. このアラームに入らないもの: 関数が制限時間で切れて `rag_request` 行を出せなかった実行。利用者には 504 が返り、`P1-rag-api-5xx` と Lambda の `Errors` で分かる
10. 2026-12-03 の見直し: p90 は「5 分ごとの p90 が 20 秒超の 5 分が、直近 1 時間に 3 つ以上」で鳴らす。25 秒超えのアラーム（5. で P2 にしたもの）は外した。30 日の再現で、今までの形は p90 が 30 回・25 秒超えが 24 回鳴り、どれも間が空いた後の 1 問目のような 1 件の遅い質問だった。新しい条件は 2 回で、遅い質問が 1 時間に 3 件以上続いた 2 回（11/23 午前・12/03 午前）を両方捕まえる。根拠の表は §1.1
11. ストリーミング回答（`rag-stream`）の `P2-rag-stream-duration-p90` も、同じ考え方で `rag_request` 行の `latencyMs` から作る数字（`EleKnowledge/<環境>/Rag` の `StreamLatencyMs`）を見る。数えるのは通常モード（`mode=normal`）だけで、法令のストリームは数えない（§5.9.1）

### 5.3 回答が空・変
1. `/admin/failures` に not_found が増えていないか（KB 側の変化）
2. rag ログにエラー行が無いか
3. 直前のデプロイ（§8 の記録）と時刻を突き合わせ、必要なら §8 でロールバック

### 5.4 管理画面の数字が止まった
1. `P2-metrics-*` アラーム
2. `metrics-aggregator-dev` を `{"date": "YYYY-MM-DD"}` で手動 invoke（同じ日付は上書きされる）

### 5.5 アーカイブ失敗（P1-chat-archive-*）
1. Lambda ログで原因（S3 権限 / 障害）を確認する。失敗通知は、再試行を使い切った後にS3へ失敗記録が作られたことを示す。
2. `s3://eleknowledge-chat-archive-dev-<account>/aws/lambda/` 配下の失敗記録を取得する。S3失敗宛先はメタデータに加え、元のDynamoDB Streamsイベント全体を JSON の `payload` に保存する。
3. `payload` を JSON として復元し、`Records` 配列の件数、`eventID`、`NewImage` / `OldImage`、重複の有無を確認する。保存JSONそのものや小文字の `records` をそのままLambdaに渡さない。
4. 原因解消後、復元した `payload` を `eleknowledge-chat-archive-dev` に手動 invoke する。`chatlogs/dt=.../` への出力後、同じ照合を行い、記録する。
5. 通知はSQSではなくS3オブジェクト作成に対するSNS通知であるため、削除対象のメッセージはない。復旧記録を残して障害をクローズする。

### 5.6 Cognito のメール送信上限（P1-cognito-email-errors / P1-cognito-signups-45・50 / P2-cognito-signups-40）
- 背景: サインアップ・確認コード再送・パスワード再設定の確認メールは Cognito 既定の送信で、**AWSアカウントあたり 1 日 50 通**。リセットは **09:00 UTC（18:00 JST）**。SES 未設定のため増やせない（issue #99）
- 検知: (a) サインアップ数が 40 / 45 / 50 に達した（`SignUpSuccesses`、再送・再設定は含まない）、(b) Cognito が `Exceeded daily email limit` 等のエラーを返した（CloudTrail → EventBridge。SNS 本文に API 名・エラーコード・本文が入る）
- 利用者側の表示: 画面が自動で「本日のメール送信数が上限に達したため…明日以降に」を出す。サインアップの場合はアカウントが未確認で作成済みのことがあるため「翌日、確認画面の『確認コードを再送信』から」と案内される（PR #102）
- 対応:
  1. 問い合わせには「18時以降に確認画面の再送から。『登録が完了していません』と出た人だけ新規登録をやり直す」と案内
  2. **上限に当たった人を個別に救う（推奨）**: `python scripts/ops/confirm_unconfirmed_users.py list` で未確認アカウントを一覧 → 正式な社内情報で対象メールと本人を照合し、確認者・日時・根拠・結果を社内記録へ残す → `confirm --emails <address> --verified-by <担当者> --evidence-ref <社内記録参照>` で確認済みにする。自己申告だけでは実行しない。
  3. 登録が集中する見込みなら **事前発行**（`scripts/ops/provision_users.py`、CSV から招待メールなしで作成し初期パスワードを配布。PR #101）
  4. 恒久対策は SES への切替（送信元ドメイン検証 + 本番アクセス申請 + Cognito の `DEVELOPER` 設定）。issue #99
- 初回に到達したときは、SNS 本文のエラーコードと本文を issue #99 に記録し、画面側の判定（`classifyAuthError`）と一致しているか確認する

### 5.7 社内用語集（S3）を差し替えたとき

> 最終検証: 2026-11-18 — コード（`lambda/rag/rag-function/glossary.py`）の読み込み・再試行の規則を確認。実環境での操作は未実施

用語集は RAG Lambda のコンテナごとに 1 回だけ S3 から読み、結果を保持する。差し替えても、すでに動いているコンテナは古い内容のままになる。

1. 一時的な失敗（権限・通信・タイムアウト）は、ログの `glossary load_failed ... retry_in=30s` で分かる。30 秒おきに読み直すので、S3 や権限を直せば待つだけでよい。
2. 形式の不正（JSON が壊れている・`entries` が無い）は `retry_in=permanent` と出る。**そのコンテナは S3 を直しても読み直さない**。直したあとは、RAG Lambda のコンテナを入れ替える（環境変数 `GLOSSARY_KEY` などを変えない更新でも、関数のコードか設定を更新すれば新しいコンテナになる。デプロイ手順は §8）。
3. 正常に読めた用語集の差し替えも同じで、コンテナが入れ替わるまで古い版が使われる。反映したいときは 2. と同じく入れ替える。
4. 確認は、ログの `glossary loaded version=... aliases=...` の版と件数、または検索トレースの `glossary.version` と `matchedIds`（項目 ID のみ。説明文は残らない）で行う。
5. 用語集を無効にするときは `GlossaryBucket` または `GlossaryKey` を空にして更新する（S3 にも触らない）。

### 5.8 KB 0 件アラーム（P2 警告 / P1 インシデント）

> 最終検証: 2026-12-09 — 「場所」「数える元」のストリームの関数の分だけを、監視テンプレート（`RagStreamKbZeroHitFilter`）と `telemetry.py`（`log_request`。同期とストリームで同じ `rag_request` 行）に照合。未デプロイで、実環境での値の入り方・発報は未確認

- 意味: 検索の回答が `responseType=not_found` になった件数を 1 日（86400 秒）で数える。**1 件以上で P2 警告**（件名 `P2-warning-kb-zero-hit`）、**2 件以上で P1 インシデント**（件名 `P1-kb-zero-hit`）。全モード（通常検索と法令モード）を数える。not_found は「検索 0 件」だけでなく「弱い検索ゲートで根拠が足りない」も含む。エラーではないため 5XX のアラームは鳴らない（2026-11-19 の KB 切替では、これが約 2 時間気づかれなかった原因）。
- 場所: 監視スタック `infrastructure/sam/monitoring-template.yaml`（MetricFilter `KbZeroHitFilter` と、ストリームの関数の分の `RagStreamKbZeroHitFilter`、Alarm `KbZeroHitWarningAlarm` / `KbZeroHitAlarm`）。通知先は既存の `AlertTopic`（メール購読）の 1 つだけ。件名はアラーム名で区別する
- 数える元: rag と rag-stream の `rag_request` 行の `responseType`（`lambda/rag/rag-function/telemetry.py`）。2 つの関数の分を同じメトリクスに足すので、同期の回答とストリーミングの回答を合わせた件数で鳴る（rag-stream の分は、`RagStreamFunctionName` を渡した環境だけ。2026-12-09 に追加。それまでは、ストリーミングで返した回答の not_found は数えていなかった）。メトリクス `EleKnowledge/Rag` の `KbNotFoundRequests`。閾値はパラメータ `KbZeroHitWarningThreshold`（既定 1）と `KbZeroHitIncidentThreshold`（既定 2）。期間は 1 日で固定
- 最初の確認（上から順に）:
  1. 直近の `rag_request` 行で `responseType` が `not_found` に偏っているか。質問の内容は見ず、件数と `mode` だけを見る（通常モードをストリーミングで返す環境では、通常モードの行は `/aws/lambda/rag-stream-<env>` の側にある）
  2. スタックのパラメータ `KnowledgeBaseId` と、共有 KB の現在の ID が一致するか（SSM `/eleknowledge/dev/knowledge-base-id` の値も比べる）。KB を切り替えたのに RAG 側を更新していない、または逆の場合がある
  3. `rag-error-lines` の保存クエリで Retrieve 系のエラー（`stage=retrieve`）が出ていないか。出ていれば権限・KB 状態を確認
  4. KB のデータソース同期が直近で失敗していないか（Bedrock コンソールの Knowledge Base → データソース）
- 対処: 原因が KB ID の不一致なら、スタックの `KnowledgeBaseId` を正しい ID に戻して再デプロイ（§8 のロールバック手順に準じる）。同期失敗なら同期を再実行する。業務上の判断（対象資料の追加・除外）が絡む場合は勝手に KB を切り替えず、関係者で決める
- 既知の限界: 件数だけで判定する。平日の日中に業務上の答えにくい質問が 1 日に 2 件続くと、誤検知しうる。件数と比率（総質問数に対する割合）を組み合わせる改善は後続課題。閾値は見直しの対象（誤検知が増えたらパラメータで上げる）

### 5.9 ストリーミング回答のアラーム（rag-stream）

> 最終検証: 2026-12-15 — 監視テンプレート・環境別メトリクスの producer/alarm・parameter fallback をコードと unit tests で照合。AWS 公式の CloudWatch namespace / Alarm と CloudFormation parameter 更新資料も確認。AWS 配備・実値・発報は未確認
> 2026-11-24 の検証: 監視テンプレートと `lambda/rag/rag-function/app.py`（`handle_stream_request`）・`telemetry.py` の照合（3. の p90 の鳴り方だけ 2026-12-03 に監視テンプレートと共有 dev の 30 日のアラームの履歴で照合）。今回の照合は、名前空間の切替と `RagFunctionName` の既定に関わる所だけ
> 2026-12-16 の照合: 切り替えの間の確認の手順（検索の条件と範囲）だけ。条件は監視テンプレートの `StreamAnswerLost` のフィルターと照合し、範囲は[メトリクスフィルターが届いた行に働くこと](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/MonitoringLogData.html)から決めた。AWS では未確認

- 意味: 通常モードの回答を届いた順に出す経路（`POST /rag/query/stream`、関数 `rag-stream-<env>`）の検知。応答が始まった後の失敗は API Gateway では 200 に見えるので、5XX のアラームには乗らない。設計は [ストリーミングの設計](design-2026-11-20-rag-streaming.md) 6.4
- 場所: 監視スタック `infrastructure/sam/monitoring-template.yaml`。パラメータ `RagStreamFunctionName`（例: `rag-stream-dev`）を渡した環境だけに、アラーム 6 つ・メトリクスフィルタ 6 つ・保存クエリ 1 つ（`rag-stream-latency`）を作る。空のままなら作らない。検索 0 件とエラー行の 2 フィルターは同期関数と同じメトリクスに足す
- メトリクス名前空間の切替: `StreamFirstTextMs`・`StreamAnswerLost` は `EleKnowledge/Rag` から `EleKnowledge/<環境>/Rag` に移す。CloudWatch のメトリクスは名前空間を含む別々の時系列で、旧データは新しい時系列へ移らず、15 か月間新しいデータが無ければ旧時系列は期限切れになる。アラーム名は変えず、同じアラームの参照先を更新するため、過去 30 日以内の状態履歴はアラーム名で確認できる。配備後は両フィルターの出力先とアラームの `Namespace` が同じ環境名になったこと、新しい namespace に値が入りアラームがそれを読むことを確認する。利用者に失敗を意図的に起こして `StreamAnswerLost` を試さない。フィルターとアラームは順番を決めずに更新されるので、切り替えの間に出た行は旧い名前空間に入り、新しい名前空間を読むアラームには届かない。スタックの更新の開始から完了（ロールバックした時はその完了）までの時間帯を CloudFormation のスタックイベントで確かめ、`/aws/lambda/rag-stream-<env>` に失敗の行が無いかを Logs Insights で確認する。検索の範囲は、開始の 5 分前から完了の 5 分後までに広げ、完了から数分おいてから調べる（フィルターは行が CloudWatch Logs に届いた時に働く。行の時刻は出力した時刻なので、開始の直前に出て切り替えの間に届いた行は、時間帯ちょうどの検索では漏れる）。条件は `StreamAnswerLost` のフィルターと同じ `filter event = "rag_request" and streamed = 1 and statusCode >= 500` にし、モードや所要時間では絞らない（保存クエリ `rag-stream-latency` は通常モードだけなので、法令の行を見落とす）
- 入れる前に: ロググループ `/aws/lambda/rag-stream-<env>` が要る（関数を 1 回呼べばできる）。無いとスタックの更新が失敗する
- 数える元: `rag-stream` の `rag_request` 行（`streamed: true`・`statusCode`・`latencyMs`・`firstDeltaMs`）と、Lambda の標準の `Duration`・`Errors`。質問文・回答は行に出ない
- 最初の確認（上から順に）:
  1. `P1-rag-stream-answer-lost`: `rag_request` 行で `streamed` が true・`statusCode` が 500 以上の行を探し、同じ `requestId` のエラー行で原因（Bedrock・KB・DynamoDB）を見る。回答は保存されていないので、利用者には質問の送り直しを案内する
  2. `P1-rag-stream-errors`: 関数が制限時間（`RagStreamLambdaTimeout`、既定 120 秒）で切れたか、起動に失敗したか。`REPORT` 行の `Duration` と `Status: timeout` を見る
  3. `P1-rag-stream-duration-max` / `P2-rag-stream-duration-p90`: §5.2 と同じく Bedrock の `InvocationLatency` を見る。p90 の 2 つは、5 分ごとの p90 が超えた 5 分が直近 1 時間に 3 つ以上で鳴る（2026-12-03。1 件の遅い回答では鳴らない。§1.1）。`P2-rag-stream-duration-p90` が数えた行は、保存クエリ `EleKnowledge/<環境>/rag-stream-latency` で遅い順に見る（通常モードだけ。§5.9.1）
  4. `P2-rag-stream-first-text-p90`: `firstDeltaMs` が大きい行の検索トレースで、KB 検索の時間（`latencyMs`）を見る
  5. `P1-rag-stream-throttles`: 関数が同時実行の上限で断られた。質問は処理されていない（画面にはエラーが出る）。Lambda の `ConcurrentExecutions` と、アカウントの同時実行の上限を見る（`P1-rag-throttles` と同じ見方）
- 止めるとき: 画面は `NEXT_PUBLIC_RAG_STREAMING` を外して配信し直すと同期の回答に戻る。サーバーは `RagStreamingEnabled=false` で経路ごと消える（画面は経路が無いと分かると同期でやり直す）
- 見えないもの: 途中で通信が切れて、画面が履歴から読み直して出せた回答の件数は、サーバーからは分からない（200 で正常に見える）
- しきい値は 30 問の実測から決めた初期値。オンにして 2 週間の実績で見直す

#### 5.9.1 全文の p90 は通常モードだけを数える（2026-12-03）

> 最終検証: 2026-12-03 — 監視テンプレートと `telemetry.py`（`request_mode_of`）・`app.py`（`handle_stream_request`）の照合、フィルターの条件を CloudWatch Logs の `TestMetricFilter`（読み取りだけ）で合成の行に当てて確認、共有 dev の `rag-stream-dev` の 30 日のログで件数を確認（`rag_request` 行は 1 件・`mode=normal`）。未デプロイで、実環境での値の入り方・発報は未確認

- なぜ: 法令チャットもストリームで返すようになる（設計 10 章 L10）。Lambda の `Duration` は関数の時間で `mode` で分けられず、法令の回答（生成だけで 15〜23 秒）が混ざると、通常モード用の 20 秒の p90 が鳴り続ける
- 数え方: `rag-stream` の `rag_request` 行のうち、`streamed` が true・200 か 500 以上・`latencyMs` が 0 以上の行を、`mode` で分けて数字にする（名前空間は同期と同じ `EleKnowledge/<環境>/Rag`）
  - `mode=normal` → `StreamLatencyMs`。`P2-rag-stream-duration-p90` はこれを見る
  - `mode=law` → `StreamLawLatencyMs`。**アラームは置かず、数字だけためる**。2 週間の実績を見てから値を決める
  - `mode` の無い行は、どちらにも入らない（`!=` では数えない）。今のサーバーは `rag_request` 行に必ず `normal` か `law` を出す（`law` 以外の値・本文を読めない時は `normal`）。この前提が変わる時はフィルターも見直す
- モードで分けないもの: `P1-rag-stream-duration-max`（関数の最大時間。制限時間の手前の検知なので法令も含めて見る）・`P1-rag-stream-errors`・`P1-rag-stream-answer-lost`・`P2-rag-stream-first-text-p90`
- 法令の時間を見る時: 保存クエリ `rag-stream-latency` の `mode = "normal"` を `mode = "law"` に替えて流す

### 5.10 じっくり調査ワーカーの失敗記録（#295、未配備）

> 最終検証: 2026-12-16 — 失敗先に届く失敗と、受付で `Invoke` が拒否された時の検知の書き分けだけを、`research_api.py`（`dispatch_failed`・503）と `research-template.yaml`（`ResearchWorker` の `OnFailure`・`P1-research-api-5xx`）と照合。ほかは 2026-12-13 に設計 `docs/design-2026-09-24-rag-two-modes.md` §4.3 と監視テンプレートのアラーム条件を照合したまま。アラームの配備・発報は未確認。

- `P1-research-worker-failures` は、非同期の起動が受け付けられた後の失敗（未処理例外だけでなく Lambda のタイムアウトなど）の OnFailure 失敗記録の新規到着を `AWS/SQS` `NumberOfMessagesSent` で検知する。受付の Lambda で `Invoke` 自体が拒否された時（`DispatchFailed`・503）は、非同期のイベントが受け付けられていないので失敗先には届かない。既存の `P1-research-api-5xx` と受付のログ `dispatch_failed`（`/aws/lambda/` の調査 API の関数）で見る。`P1-research-worker-delivery-failures` は `AWS/Lambda` `DestinationDeliveryFailures` で SQS への配信失敗を検知する。どちらも 5 分に 1 件以上で発報し、`ResearchEnabled` の場合に限り作成、`AlertTopicArn` 指定時だけ通知する。処理済みの失敗、GET 時の `queued` / `running` 回収、既存の返金条件は変えない。
- 通知後は `/aws/lambda/rag-research-worker-<環境>` と Lambda の `Errors`・`Duration`・`Throttles`、`REPORT` 行の終了状態を確認する。`research_worker_unhandled` は実行中の未処理例外の記録であり、起動前の失敗やタイムアウトでは出ない場合がある。配信失敗では SQS 宛先と worker role の `sqs:SendMessage` 権限を確認する。SQS の失敗記録本文やイベント内容は取得・開示・コピーしない。
- SQS は記録専用で、自動消費・再送・再実行をしない。ジョブ状態と返金は既存の受付時・GET 時の条件付き回収で確認し、アラームを理由に手動更新しない。
- `OK` は、新しい失敗記録が無い場合だけでなく、`TreatMissingData: notBreaching` により評価期間のデータ欠測でも表示される。ジョブの復旧やキューが空であることは示さない。

## 6. データ保全と保持期間

> 最終検証: 2026-10-05 — develop の DynamoDB / ログ保持設定と 2026-09-30 AWS 読み取り専用観測記録を照合

| データ | 保持 | 場所 |
|---|---|---|
| 会話ログ（利用者に見える） | 60 日（TTL、不変条件） | DynamoDB `chatlogs-dev` |
| 会話ログの正本 | 無期限（60 日で IA、180 日で Glacier）。バージョニング有効 | S3 アーカイブ + Athena |
| 日次 KPI | TTL 無効（2026-09-30 の AWS 観測）。aggregator が書く `ttl` 属性だけでは DynamoDB 項目は削除されない | DynamoDB `metrics-dev` |
| Lambda ログ | 365 日 | CloudWatch Logs |
| Lambda ログのバックアップ（`rag`・`rag-stream`） | 無期限（移し替え・期限切れの規則なし）。2026-12-14 追加・未配備 | S3 アーカイブの `logs/lambda/`（§6.1） |
| API Gateway 実行ログ | 90 日 | CloudWatch Logs |
| 保持期間の再設定 | `python scripts/ops/set_log_retention.py --env dev`（対象は EleKnowledge の関数名・API 名に限定） | — |

### 6.1 Lambda のログのバックアップ（Firehose）

> 最終検証: 2026-12-14 — `chat-archive-template.yaml` の定義と、AWS の読み取り（2 つのロググループの量・既存のサブスクリプションが無いこと・バケットのライフサイクル）を照合。スタックは未配備

ログは機能の改善と比較に使うので、CloudWatch Logs の保持期間（365 日）より長く残す（2026-12-14 itai 決定）。

- **仕組み:** `/aws/lambda/rag-<env>` と `/aws/lambda/rag-stream-<env>` のサブスクリプション（`eleknowledge-log-backup`、全部の行）→ Firehose（`eleknowledge-log-backup-rag-<env>`・`eleknowledge-log-backup-rag-stream-<env>`）→ S3 アーカイブの `logs/lambda/<関数名>/YYYY/MM/DD/`。日付は、そのファイルの中で最も早く Firehose に届いた行の UTC の日で、イベントの時刻の日ではない。23:59 と翌 0:01 に届いた行が同じファイルに入ると、両方とも前の日のフォルダに置かれる。届いた日で探す時は前の日のフォルダも見る。イベントの日で探す時は、イベントの時刻から Firehose に届くまでのずれ（CloudWatch Logs が受け取るまでの遅れ。14 日前の時刻まで受け付ける。CloudWatch Logs から Firehose へのやり直しの分も入る）を見込む。Firehose から S3 への配信の遅れ（ふだん 15 分ほど。S3 の障害の後は最大 24 時間）は、フォルダの日付には効かず、ファイルが読めるようになるまでの目安。届いた日の範囲が分からない時は、関数のフォルダ全体を読み、行の中の `logEvents[].timestamp` で絞る（量が小さいので全体を読んでよい）。定義は `infrastructure/sam/chat-archive-template.yaml`。パラメーター `LambdaLogBackup` の既定は `disabled` で、2 つのロググループが両方ある環境でだけ `enabled` を渡して配備する（無いロググループへのサブスクリプションの作成は失敗し、スタックの更新が止まる。ロググループは関数が初めてログを書いた時にできる）
- **形:** gzip の JSON Lines。1 行が CloudWatch Logs のサブスクリプションの 1 件で、`logGroup`・`logStream`・`logEvents`（`id`・`timestamp`・`message`）を持つ。Firehose で展開して 1 行ずつに分け、gzip で圧縮し直す。本文だけの取り出しは使わない（`print` の行には時刻が無く、外すと時刻が消えるため）。ふだんは 15 分ほどで届く（バッファ 900 秒）
- **置き場所の決まり:** `aws/lambda/` には置かない（失敗の通知 `ArchiveFailureEventRule` の対象のため）。`logs/` には移し替え・期限切れの規則を付けない（量が小さく、Glacier では読むたびに戻しの手続きが要るため）
- **届かない時の確かめ方:**
  - 展開などの処理で失敗した行は `logs/errors/<関数名>/<失敗の種類>/` に出る（S3 に書ける時だけ）
  - S3 に書けない障害（権限・バケットの問題）の時は、`logs/errors/` にも書けない。Firehose は最大 24 時間やり直し、その間に直らなければ、その分は失われる。CloudWatch のメトリクス（名前空間 `AWS/Firehose`、ストリーム名で絞る）の `DeliveryToS3.Success`（1 を下回る）と `DeliveryToS3.DataFreshness`（900 秒を大きく超える）で見る。アラームは付けていない（2026-12-14 時点）
  - 元のログは CloudWatch Logs に 365 日残る。失った区間は、CloudWatch Logs が受け取った時刻の区間（UTC）を指定して取り直す: `python scripts/ops/backup_lambda_logs.py --env dev --ingested-from 2026-12-20T00:00:00Z --ingested-to 2026-12-21T06:00:00Z`（先に `--dry-run`。区間の終わりから 15 分たってから流す。受け取った直後のイベントは検索に出ないことがあるため）。区間は障害の始まりの少し前から、直ったことを確かめた時刻までを取る。`logs/lambda/<関数名>/backfill/recover-<開始>-<終わり>/` に書かれる。障害の前後に Firehose が届けた行と重なった分は、イベントの `id` で見分ける
- **権限:** Firehose の役割は `logs/*` への書込みだけ。CloudWatch Logs の役割は 2 本の Firehose への `PutRecord(Batch)` だけ
- **費用:** 東京の Direct PUT は $0.036/GB（1 件ごとに 5KB 単位で切り上げ）、展開は $0.00403/GB、固定費なし（2026-12-14 に Price List API と Firehose の FAQ で確認）。2026-11-14〜12-14 の流入は `rag-dev` 171KB（1,063 件）・`rag-stream-dev` 22KB（117 件）で、最悪でも月 $0.001 未満
- **サブスクリプションより前の分:** 配備から 15 分以上たってから 1 回だけ `python scripts/ops/backup_lambda_logs.py --env dev`（先に `--dry-run`）。CloudWatch Logs がサブスクリプションを作った時刻まで（ちょうどを含む）に受け取ったイベント（`ingestionTime` で判定。サブスクリプションは作った後に受け取った分だけを送るため。ちょうどの分は Firehose に届いたか公開の仕様で確かめられないので含める）を、`logs/lambda/<関数名>/backfill/<サブスクリプションを作った時刻>/YYYY/MM/DD/` に同じ形で書く（目印 `"backfill": true`）。既にあるキーには書かず、S3 には「無い時だけ書く」で書く（同時に流しても上書きしない）。サブスクリプションを作り直した時は別のフォルダになるので、止めていた間の分も拾える。重なったイベントは `id` で見分ける
- **保持期間をそろえる:** `rag-stream-<env>` は `set_log_retention.py` の対象に入れた（365 日）。dev での実行は、バックアップが届くのを確かめてから

## 7. 生成モデルと推論プロファイル

### 7.1 現在の構成
> 最終検証: 2026-09-29 — Phase 2 SAM の既定値と生成モデル設定を照合

- 生成モデル: **Sonnet 5**（`global.anthropic.claude-sonnet-5`、2026-09-09 23:02 JST 切替）。環境変数 `BEDROCK_MODEL_ID` で指定。採用条件・見直し条件の正本は PR #119
- `model_profile.py` の能力表に基づき、`temperature` / thinking / effort をモデル別に組み立てる。見出し生成・検索語書き換えでは thinking を無効化できない effort 対応モデルに `effort=low` を送る。能力表にも `MODEL_PROFILE_JSON` にもないモデルは、既定で最小リクエストを送りモデル既定に任せる。
- 本番の既定モデルは Sonnet 5 のまま。モデルを切り替える場合は次の手順で評価する。

### 7.2 推論プロファイルの仕組み（切替・費用分離のために知っておくこと）
- Bedrock のモデル呼び出し課金はモデルとトークン数で計上され、Lambda のようにリソース単位でタグを付けられない
- **システム定義プロファイル**（`jp.` / `global.` など）は AWS が用意した呼び出し口。`jp.` は国内リージョンで推論（+10%）、`global.` は世界分散（プレミアム無し）。Sonnet 5 は東京では `global.` のみ
- **アプリケーション推論プロファイル**は自分で作る呼び出し口で、タグを付けられる。これ経由の利用は請求にタグ付きで載り、CloudWatch のメトリクスも ModelId = プロファイル ARN で分離される
- ただし本アカウントでは **global を元にしたアプリケーションプロファイル経由の呼び出しが SCP で拒否される**（元モデル ARN がリージョン無しになるため）。`jp.` を元にしたものは通る。作成済みの `EleKnowledge-rag-dev-sonnet5-20260909` は SCP 見直し後に使う
- したがって当面は global を直接指定し、**推論コストはトークン数 × 単価で算出**する（P1 の検索トレースで実装）

### 7.3 モデルを切り替える手順
> 最終検証: 2026-10-10 — RAG ロールの権限を絞る（種別パラメータ）
> 最終検証: 2026-10-01 — `MODEL_PROFILE_JSON` の API 指定を追記し実装と照合

1. 新モデルが出たら `lambda/rag/rag-function/model_profile.py` の既知能力表に追加するか、SAM の `ModelProfileJson`（環境変数 `MODEL_PROFILE_JSON`）で能力を指定する。JSON の形式は `{"sonnet-5-5":{"sampling":false,"thinking_disable":false,"adaptive":true,"effort":true},"gpt-6-luna":{"api":"converse"}}`。API は `invoke` / `converse`。モデル名を含まない application inference profile ARN の場合は、JSON キーに ARN 全体を指定する。
2. 互換用の SAM パラメータ `BedrockRequestStyle`（環境変数 `BEDROCK_REQUEST_STYLE`）は非推奨。既定 `auto` は能力表の判定どおりにし、判定できないモデルでは最小リクエストを送る。`new` は判定できないモデルを新世代扱い（sampling なし、thinking を disabled にできるとは仮定せず最小リクエスト）、`legacy` は判定できないモデルに `temperature` を送る。既知能力表または `MODEL_PROFILE_JSON` で判定できるモデルはこの設定より優先される。新モデルの能力指定には `MODEL_PROFILE_JSON` を推奨する。
3. `sam deploy`（phase2）で `BedrockModelId=<推論プロファイル ID>` を指定する。application inference profile ARN を渡すときは `BedrockModelIdType=application-profile` も指定する（`QueryRewriteModelId` も同様に `QueryRewriteModelIdType`）。種別と値の組み合わせはテンプレートでは検証されない。推論プロファイルと関連モデルの IAM 許可範囲は Phase 2 テンプレートで管理する（Global Cross-Region は Global foundation model ARN も認可対象）。詳細は [AWS の Global Cross-Region IAM 要件](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html) を参照。
4. 本番の既定モデルはこの手順では変更しない。評価環境で評価セットを実行し、回答品質・引用・レイテンシ・Bedrock 費用を比較して記録する。採用判断後にだけ運用モデルの切替を別途行う。

### 7.4 GPT-6 Luna を開発環境で試す
> 最終検証: 2026-10-10 — RAG ロールの権限を絞る（種別パラメータ）
> 最終検証: 2026-10-01 — Luna モデルカード、Converse API / IAM 要件、濫用検知のデータ保持説明を照合

- デプロイ時に `BedrockModelId=global.openai.gpt-6-luna` を指定する（システム推論プロファイルなので `BedrockModelIdType` は既定の `system-profile` のまま。application inference profile ARN で呼ぶ場合だけ `BedrockModelIdType=application-profile`）。Phase 2 の既定値（Haiku 4.5）は変更しない。能力表で `api=converse` が選ばれ、本文・見出し・検索語書き換えが Converse 経由になる。
- Lambda 実行ロールには `bedrock:InvokeModel` が必要。Converse は同じアクションで認可される。Global inference の inference-profile ARN、呼出元リージョンの foundation-model ARN、リージョンなし foundation-model ARN を許可する。既存のリージョンワイルドカードがリージョンなし ARN にも一致する。Converse 呼び出しに project/default ARN は追加しない。
- Luna は画像入力に対応する。Converse で reasoning effort を設定するフィールド名はモデルカードで確認できなかったため、追加フィールドを送らずモデル既定値を使う。
- `global.` は世界中の対応商用リージョンへ推論を振り分ける。**国内処理は保証されない**。濫用検知では classifier がフラグした入力・出力を自動検知用に最大30日保持する場合があり、Global 推論では処理先リージョンに保持される。投入データを選ぶ前に [AWS の濫用検知とデータ保持](https://docs.aws.amazon.com/bedrock/latest/userguide/abuse-detection.html) を確認する。
- 比較時は [モデル比較手順](eval-2026-09-09-model-bakeoff.md#再実行手順2026-10-01) の `--save-retrieval` / `--load-retrieval` を使い、同じ Retrieve 結果を再利用する。

## 8. デプロイとロールバック

> 最終検証: 2026-10-14 — #181のRAGログ版のSAM配線・必須指定をコードとテストで照合。AWS反映は未実施。

phase2を反映するときは`RagLogicVersion=<検証済みソースのGit SHA>`（7〜40桁の小文字16進）を必ず渡し、コード更新のたびに同じソースの版へ更新する。設定値は`RAG_LOGIC_VERSION`としてログへ出る。`--parameter-overrides`を使う場合は、現在のモデル・KB・法令ゲートなど維持する値も全て渡す。反映後にCloudWatchの`ragLogicVersion`が指定値であり、`unknown`でないことを確認する。

- **ルール**: develop へのマージ（＝Amplify が自動配信）と本番スタックの deploy は **定時後** に行う（AGENTS.md）
- 手順: 統合ブランチを作る → `sam build` → `sam deploy --no-execute-changeset` で changeset を作る → 内容（Add / Modify / Replace）を確認 → `execute-change-set`。Replace が出たら止まって確認
- **announcements-monitoring は必ず TTL 無効化を含むテンプレートから**（develop 単体から作ると TTL が再有効化される事故があった）
- 配信構成の記録は issue #86 のデプロイ記録に残す（Lambda の CodeSha256、環境変数、KB ID、モデル ID、フロントの commit）
- ロールバック: 旧コードだけでなく **モデル ID と環境変数の組合せ** を指定して phase2 を再デプロイする（例: `BedrockModelId=jp.anthropic.claude-haiku-4-5-20251001-v1:0` + 当時の commit）

### 8.1 chatlogs 日別 GSI への移行（issue #130）

> 最終検証: 2026-12-03 — 手順 2 の注意・手順 7（管理画面の一覧の切替と前提）を chat-management の実装・phase2 テンプレートと照合。共有 dev の GSI は 2026-12-03 作成済み・ACTIVE、実データで Scan と日 × 10 シャードの Query の一覧の一致を確認。phase2 は未配備
> 最終検証: 2026-10-14 — 手順・コードとdevのテーブル定義・本文を取得しない件数/容量を照合。GSI未作成・未デプロイ。書込み・集計の統合検証は合成データ専用テーブルで行い、実データの移行は別途実施する。期限2026-10-23。

目的: 集計と管理画面の一覧（失敗・要望）の全件 Scan を廃止する。順序を守らないと、キーの無い行が集計から漏れる（欠損）。

1. **GSI 追加（phase1 / `chatlogs-<env>`）**: `sam deploy --no-execute-changeset` で changeset を作り、`ChatLogsTable` が **Modify のみ**（Replace なし）で、追加される GSI が `metricDayShard-timestamp-index` の 1 つだけであることを確認してから execute する。CloudFormation は 1 回の更新で GSI を 1 つしか追加できない（AWS の仕様）。
   - 確認: `aws dynamodb describe-table --table-name chatlogs-<env>` で該当 GSI の `IndexStatus` が `ACTIVE` になるまで待つ（作成は非同期で、ACTIVE までは Query 結果が不完全）。
2. **書込み側（phase2 / rag-function・chat-management）**: 新規行に `metricDay` / `metricDayShard` を付けるようになる。この時点で旧集計（Scan）は従来どおり動く。
   - **注意**: 管理画面の一覧を Query にした版（手順 7。issue #130 の一覧の切替 PR 以降の phase2）は、書込み側と一覧の切替を同時に入れてしまう。手順 3・4 が済んでいない環境にこの版を入れると、キーの無い行が一覧から欠け、`incomplete` にも出ない。手順 1・3・4 が済んでいない環境の手順 2 には、一覧の切替より前の phase2 を使う。
   - 確認: 送信後に chatlogs の新しい行に `metricDayShard` が付いていること（本文は見ない）。
3. **バックフィル（ローカル実行。Lambda には入れない）**:
   - `python scripts/ops/backfill_chatlogs_metric_day.py --table chatlogs-<env>`（dry-run。件数だけ出る）
   - 件数を確認してから `--apply --rps 20`。既にキーのある行は条件付き更新で上書きしない。再実行しても二重付与にならない。
   - 完了後に dry-run を再実行し、`would_update`・`skipped_bad_timestamp`・`errors`がすべて0であることを確認する。不正timestampを黙って移行完了扱いにしない。
   - 注意: 更新は DynamoDB Stream に出る（MODIFY）。chat-archive が S3 へ追記するため、行数ぶんのアーカイブ書込みが増える（一回限り）。
4. **照合**: `python scripts/ops/backfill_chatlogs_metric_day.py --table chatlogs-<env> --verify-days 3`。直近 3 日について、全件 Scan の数え上げと GSI 全シャードの Query 件数が一致すること（`match: true`）。不一致なら、書込み中の差かを見て再実行する。
5. **集計の切替（announcements-monitoring）**: 集計コードと IAM（Scan 削除、Query 追加）を同じデプロイで出す。切替前に、直近 3 日の `overall` 行の値（`queries` / `feedbackGood` / `feedbackBad` / `notFound` など）を控える。切替後に `{"date": "YYYY-MM-DD"}` で 3 日を再集計し、chatlogs 由来の値が控えと一致することを確認する（CloudWatch 由来の値は時間帯で変わり得るので対象外）。
6. **比較の記録**: 読取り容量（`chatlogs-<env>` の GSI `ConsumedReadCapacityUnits`）、`metrics-aggregator-<env>` の実行時間、スロットル（`P2-chatlogs-read-throttle`）を移行前後で比べ、issue #130 に一行残す。
7. **管理画面の一覧の切替（phase2 / chat-management）**: 失敗一覧（`GET /chat/admin/failures`）と要望一覧（`GET /chat/admin/suggestions`）を、日別 GSI の「日 × 全シャード」の Query にしたコードと、`ChatLogsAccess` の IAM（テーブルの `dynamodb:Scan` を外し、`metricDayShard-timestamp-index` の Query を足す）を同じ phase2 のデプロイで出す。
   - **前提（環境ごと）**: その環境で手順 1（GSI が ACTIVE）・手順 2（書込み側が入っていて、新しく書かれる行に日別キーが付くことを、RAG の回答と要望（`role=product_wish`）の両方で確かめてある）・手順 3（バックフィルが終わり、dry-run がすべて 0）・手順 4（照合が `match: true`）が済んでから、この版の phase2 を入れる。手順 2 の確認が無いと、バックフィルの後に書かれたキーの無い行が一覧から欠ける。キーの無い行は GSI に載らないため、済む前に入れると一覧から行が欠け、`incomplete` にも出ない。
   - 環境ごとの状況: 共有 dev（`chatlogs-dev`）は 2026-12-03 に手順 1・3・4 が済み、同じ日に全 619 行（当日の行を含む）に日別キーがあることを Scan で確かめてある。手順 2 も同じ日に確かめた: 当日に書かれた RAG の回答の行（質問と回答）と要望の行（`role=product_wish`、14:53 JST の動作確認の 1 件）が、どちらも `metricDay`・`metricDayShard` つきで日別 GSI から読めた。確かめた行が書かれたのは 12/3 14:51〜14:53 JST で、最後のバックフィル（2026-11-23 11:24 JST）より後なので、キーは書込み側が付けたもの。ほかの環境（itai のスタック・将来の本番）は未確認。
   - 配備の途中の数秒〜数十秒は、権限とコードの入る順のずれで、管理画面の一覧が 500 になることがある（管理者だけの画面。配備が終わってから開く）。
   - 確認: `/admin/failures` を「昨日・7 日・30 日・全期間」で開き、件数が切替前と同じこと、注記が「日別 GSI を新しい日から日ごとに Query」になっていること、`chat-<env>` のログに AccessDenied が無いこと。
   - 時間: 期間なし（保存期間 60 日＋削除待ちの余裕 7 日 = 68 日 × 10 シャード = 680 回）を 10 並列で読む。2026-12-03 の手元計測で 60 日分が約 4 秒（順番だと約 30 秒で API Gateway の 29 秒を超える）。

ロールバック: 集計コードと IAM を旧版（Scan）に戻す。GSI と書込み側のキーは残してよい（旧コードは未使用の属性を無視する）。管理画面の一覧を戻すときは、chat-management のコードと `ChatLogsAccess` の `dynamodb:Scan` を同じデプロイで戻す（コードだけ戻すと Scan が AccessDenied で 500 になる）。

シャード数（`CHATLOGS_METRIC_SHARDS`、既定10）は書込み側（phase2）と集計側（announcements-monitoring）で必ず一致させ、移行後は固定する。このバックフィルは未設定行だけを更新するため、`--shards`を変えて再実行しても既存キーは再配置されない。シャード数変更には旧キーの再配置と読取り切替を含む別の移行計画が必要。

統合検証は`python -m pytest tests/integration/test_chatlogs_metric_day.py -q`で合成データとDynamoDB互換エミュレーターを使う。実DynamoDBでの検証は運用者の`AWS_PROFILE`・`AWS_DEFAULT_REGION`を設定し、`RUN_AWS_DYNAMODB_INTEGRATION=1`を指定して同じテストを実行する。実行ごとの専用テーブルだけを作成・削除し、既存chatlogs・metricsには書き込まない。JST境界、既存行の移行、2つの書込み側、ページング、論理削除、集計値一致、再実行の冪等性を確認する。これは移行後の実データ照合の代わりではない。直近3日が空または少数の場合は、データのある日も照合対象に含める。

### 8.2 デプロイ後: WAF の無いステージが無いことを確かめる

> 最終検証: 2026-11-27 — この AWS アカウント（東京リージョン）の全 REST API のステージを実査（WAF の無い `Stage` ステージ 5 つを削除し、残り 0）。`OpenApiVersion` の効果は、SAM の変換結果（samtranslator 1.111.0）と AWS の SAM 文書で照合。点検のコマンドは、成功する場合を実環境で、取得に失敗する場合を存在しないプロファイルで実行して、最後の行の表示を確認。削除前の確認のブロックは、実環境で実行して値が返り「確認の照会は全部成功」と出ることと、値が空の時に AWS を呼ばずに「確認は失敗」と出ることを確認（削除の 1 行は、この節の形では未実行。値が空の時に AWS を呼ばずに止まることだけ確認）。直したテンプレートの AWS への配備は未実施

API を含むスタック（phase1・phase2・phase3・announcements-monitoring）を配備した後に、配備と同じプロファイル・リージョンで次を流す（Git Bash か Linux のシェル）。

```bash
PROFILE="<配備に使ったプロファイル>"; REGION="ap-northeast-1"
P="--profile ${PROFILE:?} --region ${REGION:?}"
ok=1
ids=$(aws apigateway get-rest-apis $P --query 'items[].id' --output text) || ok=0
for api in $ids; do
  aws apigateway get-stages --rest-api-id "$api" $P \
    --query "item[?webAclArn==null].[\`$api\`,stageName]" --output text || ok=0
done
if [ "$ok" = 1 ] && [ -n "$ids" ]; then echo "取得は全部成功。上に何も出ていなければ、WAF の無いステージは 0"; else echo "取得に失敗した API がある。この結果では判定しない"; fi
```

- 最後の行が「取得は全部成功」で、その上に何も出ていなければよい。「取得に失敗」と出たら、認証（SSO の期限切れなど）を直してやり直す。何も出ないことだけでは判定しない
- このコマンドは、そのリージョンの全 REST API を見る。このプロジェクト以外の API も出る。環境名（`dev` など）のステージが出た時は、WAF の関連付け（`security-waf-template.yaml`）が外れているので、関連付けを確かめる
- `Stage` という名前のステージが出た時は、次の読み取りだけのコマンドで 3 つを確かめる。満たさない行（ほかのスタックの API、`Stage` 以外の名前）は消さず、持ち主に知らせる

```bash
# 読み取りだけ。ここでは何も消さない
target="<出た行の API の ID>"; stack="<いま配備したスタック名>"; env="<環境名。dev など>"
(
  # `|| exit 1` は消さない。この形（かっこの後ろに ||）では set -e が効かないため
  P="--profile ${PROFILE:?先に PROFILE を設定する} --region ${REGION:?先に REGION を設定する}"
  : "${target:?先に target を設定する}" "${stack:?先に stack を設定する}" "${env:?先に env を設定する}"

  # 1. API が、いま配備したスタックのものか（2 列目に、そのスタック名が出ること）
  aws apigateway get-rest-api --rest-api-id "$target" $P \
    --query '[name, tags."aws:cloudformation:stack-name"]' --output text || exit 1

  # 2. スタックが持つステージ（環境名だけが出て、Stage が無いこと）
  aws cloudformation list-stack-resources --stack-name "$stack" $P \
    --query "StackResourceSummaries[?ResourceType=='AWS::ApiGateway::Stage'].PhysicalResourceId" --output text || exit 1

  # 3. 直近 60 日の呼び出し数を、Stage と環境名のステージで並べて出す
  name=$(aws apigateway get-rest-api --rest-api-id "$target" $P --query name --output text) || exit 1
  for st in Stage "$env"; do
    n=$(aws cloudwatch get-metric-statistics --namespace AWS/ApiGateway --metric-name Count \
      --dimensions Name=ApiName,Value="$name" Name=Stage,Value="$st" \
      --start-time "$(date -u -d '-60 days' +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      --period 2592000 --statistics SampleCount $P --query 'sum(Datapoints[].SampleCount)' --output text) || exit 1
    echo "$name / $st : $n"
  done
  echo "確認の照会は全部成功"
) || echo "確認は失敗。この回の結果は使わない"
```

- 削除してよいのは、**3 つとも満たした時だけ**: ①2 列目がいま配備したスタック名 ②スタックのステージに `Stage` が無い ③`Stage` の呼び出し数が 0
  - 呼び出しが 1 件も無いステージは、データ点が無いので 0 と出る。名前の指定が違っていても 0 と出るので、**環境名のステージの行に 0 より大きい数が出ていること**を、照会が正しく当たっている目印にする。環境名のステージも 0 の時や「取得に失敗」の時は、判定しない
  - 最後の行が「確認の照会は全部成功」でない時（「確認は失敗」と出た時）は、判定しない
- 3 つとも満たした時だけ、次を 1 行だけ流す。`target` が、上で確かめた API の ID のままであることを先に見る（`echo "$target"`）

```bash
aws apigateway delete-stage --rest-api-id "${target:?}" --stage-name Stage --profile "${PROFILE:?}" --region "${REGION:?}"
```

- 確認から削除までは、同じシェルで、`PROFILE`・`REGION`・`target` を変えずに続ける。途中でどれかを変えたら、確認からやり直す（確認した相手と、削除する相手がずれるため）
- 値が空のまま（別のシェルで流した時など）だと、AWS を呼ばずに止まる。シェルの既定のアカウントを見て判断・削除しないためである
  - 確認のブロックは、かっこの中の最初で `PROFILE`・`REGION`・`target`・`stack`・`env` を見る。どれかが空か、途中の照会が 1 つでも失敗すると、そこで全体が止まり、「確認は失敗」と出る
  - 削除は 1 行で、`target`・`PROFILE`・`REGION` のどれかが空なら何も起きない
- 背景: `AWS::Serverless::Api` に `OpenApiVersion` が無いと、SAM は `Stage` という名前のステージを余分に作る。スタックのリソースには現れず、WAF の関連付けも付かない。2026-11-27 に 5 つ見つかり、削除した。API の定義が変わる配備のたびに作り直されるので、テンプレート側で止めている
  - WAF 以外の守り（Cognito のオーソライザー、API のリソースポリシーによる送信元 IP の制限）が、このステージにどう効くかは API ごとに違う（例: phase1 の `/auth/login` にはオーソライザーが無い）。このステージで個別には確かめていないので、「認証があるから安全」とは扱わず、WAF が無いことだけで削除の対象にする
- 新しい API を足す時: `AWS::Serverless::Api` を明示して `OpenApiVersion: '2.0'` を書き、Api イベントは必ず `RestApiId: !Ref <その API>` で指す（`tests/unit/test_sam_api_no_extra_stage.py` が、書き忘れ・明示した API を指していない Api イベント・生の `AWS::ApiGateway::Deployment` の `StageName` を見る）。新しい API のステージには WAF の関連付けも要る
- 根拠: [AWS::Serverless::Api の OpenApiVersion](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-resource-api.html)（「AWS SAM は既定で `Stage` というステージを作る。この値を設定すると作られない」）、[Api イベントの RestApiId](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-property-function-api.html)

### SAMのデプロイ用ローカル設定

> 最終検証: 2026-12-16 — `RagFunctionName` の段落だけ。監視テンプレートの parameter default / `!If` を tests と cfn-lint で照合し、[CloudFormation のスタック更新](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-direct.html)と[変更セットのパラメータ](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets-create.html)の説明を確認（2026-12-15）。空の値の渡し方と、値の無い形の 2 通りの扱い（エラーで止まる・黙って落とす）を SAM CLI 1.165.0 の `--parameter-overrides` の解釈（届いた文字列の読み方）で確認（2026-12-16。シェルの引用符の扱いは一般の動きとして書いた）。AWS 配備・実効値・変更セットは未確認。
> 2026-10-14 の検証（`RagFunctionName` の段落のほか）: SAM設定ファイルとAWS公式CLIの`--config-file`・`--resolve-s3`・`--kms-key-id`を照合。AWSバケット設定・組織SCPの再検証は含まない。

`infrastructure/sam/samconfig-monitoring.example.toml`と`samconfig-announcements-monitoring.example.toml`を、それぞれ同じディレクトリの`.local.toml`へコピーし、既存のデプロイ成果物バケット名を各自のローカル設定から記入する。`.local.toml`はGit追跡対象外とし、共有する例には実アカウントID・メール・認証情報を入れない。既存設定を移すときはスタック名・リージョン・パラメータを保持し、バケットを新しく作らない。

`infrastructure/sam`で、`sam deploy --config-file samconfig-monitoring.local.toml --profile <profile>`または`sam deploy --config-file samconfig-announcements-monitoring.local.toml --profile <profile>`を使う。旧ファイル名でのコマンドを使い続けない。`--parameter-overrides`は設定内の一覧全体を置き換えるため、追加値だけでなく維持する値もすべて渡す。

新規スタックで `RagFunctionName` を省略する場合と、既存スタックの値を明示的に空へ変更する場合は、`Environment` に応じて `rag-dev` / `rag-prd` を監視する。既存スタックの更新で `UsePreviousValue` が使われると、テンプレートの `Default: ''` への変更だけでは保存済みの値は変わらない。配備前に、今の値は `describe-stacks`、今回適用される値は `describe-change-set`（`Parameters`）で確認する。`sam deploy` の確認画面に出るのは、今回渡した上書きとリソースの変更で、前の値を引き継ぐパラメーターの値は出ない。`prd` に `rag-dev` など誤った値が保存されていれば、所有者が正しい関数名または空を明示する。空にするときは、SAM CLI に `RagFunctionName=''`（引用符 2 つつき）が届くように書く。コマンドラインでは `--parameter-overrides "Environment=prd RagFunctionName=''"` のように、渡す値の全体を二重引用符で囲む（囲まないと PowerShell も bash も引用符を取り、`RagFunctionName=` という値の無い形で届く）。設定ファイルでは `parameter_overrides = "… RagFunctionName=''"`。値の無い形の扱いは届き方で 2 通りある。それだけが 1 つの引数として届くと、SAM CLI は形式のエラーで止まる。ほかの指定と同じ引数の中（二重引用符の中や、設定ファイルの 1 行）にあると、SAM CLI はこのパラメーターだけを黙って一覧から落とし、保存済みの値がそのまま残る。空にした時は、変更セットの `Parameters` で `RagFunctionName` の値が空で、`UsePreviousValue` になっていないことを確かめる。関数名を明示するなら `RagFunctionName=rag-prd` のように書く。既存の正しい明示値は保つ。テンプレートの既定値だけを見て配備しない。

`resolve_s3 = true`はSAMがデプロイ成果物を置くS3バケットを用意する機能であり、設定値や認証情報を保管する機能ではない。既存の移行記録では組織SCPが`PutBucketPublicAccessBlock`を拒否しているため、今回は既存バケットを維持する。将来の自動作成への移行は組織制御と権限を別途確認する。

成果物の暗号化はS3の暗号化設定と、必要ならSAMの`--kms-key-id`で管理する。KMSキーは暗号化・復号の権限を制御する鍵であり設定ファイルの保管先ではない。将来AWS内に設定を集約する場合、通常の設定はSSM Parameter Store、秘匿情報はSecrets Managerを候補とし、実行ロール・CIの認証とともに別途設計する。今回KMSキー・バケット・Secrets ManagerのAWS変更は行わない。

- 根拠: [SAM設定ファイル](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-config.html)、[sam deploy](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-cli-command-reference-sam-deploy.html)、[既存のSCP確認記録](aws-migration-runbook.md)。

## 9. コストの追い方

> 最終検証: 2026-10-20 — コストタグのAWS反映・再読取、Cost Explorerの照会拒否を照合。費用集計・請求帰属そのものは再検証していない。

- リソース費: `gyoumu012Project=ele-knowledge` で絞り、`gyoumu012Component` / `gyoumu012Usage` で分類する。**コスト配分タグの有効化は管理アカウント側の作業で、現時点では未確認**。定義・反映結果・有効化依頼文の正本は [コスト配分タグの運用](ops-cost-allocation-tags.md)。旧 `Project` は識別用タグとして維持し、`Env` はSAMから付与しない。2026-10-20に#193の7スタック適用と再読取、別管理の19件の新3キー確認・不足補完を完了した。[実施記録](ops-cost-allocation-tags.md#2026-10-20のaws反映追加確認)を参照する。19件の旧Envは保持している。
- 過去費用: 管理部門は最大12か月のバックフィルを申請できるが、当時のタグ付与が条件となる。新キー付与前の費用を新キーで復元済みとは扱わない。
- Bedrock 費: 検索トレースのトークン数 × 単価（SSM パラメータ）を日次集計し、管理画面に「今月の推定 Bedrock 費」（P1 で実装）。CloudWatch の ModelId 別トークンは他システム混在のため参考値
- 共有 KB（OpenSearch Serverless）は他システムと共有のため按分しない

## 10. 開発用依存のhigh脆弱性（#173）

> 最終検証: 2026-10-14 — npm auditとNext ESLintプラグインの依存・呼出し箇所を照合。後続PRでの変更であり、#179のcritical修正とは分離する。
> 最終検証: 2026-11-18 — glob 14.0.6 への置換後に lint・`tests/dependencies` の互換テスト・`audit:all` を再実行

`@next/eslint-plugin-next`がルートディレクトリ探索に使う`fast-glob`は、`micromatch`経由で未修正版の`braces`を取り込む（[GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm)）。この依存経路だけをnpmのscoped overrideで`glob@14.0.6`へ置き換える。Nextプラグインが使う`globSync`の絶対パス・配列・braceパターン・Windowsパスと、内部リンクのlint検出が維持されることを合成ディレクトリと実ESLintで検証する。lint規則は削除・無効化しない。glob 14 は minimatch 11 系を使い、minimatch の GHSA-g3hv-75wg-m249（11.0.1 で修正）を解消するため 13.0.6 から上げた。glob 14 の Node 要件は `18 || 20 || >=22` で、CI（`.github/workflows/ci.yml`）と Amplify（`amplify.yml`）はどちらも Node 22 のため満たす（`.nvmrc` はなし）。

これはfast-glob全APIの互換置換ではない。`glob`は`onlyDirectories`を解釈せず一致ファイルも返すが、Nextの呼出し側は存在するpages/appディレクトリだけを利用する。ファイルが混在するrootDirパターンでも内部リンク違反を検出できることをテストする。Nextプラグイン更新時は`get-root-dirs`の呼出しAPIと利用側を再確認する。他の依存へこのoverrideを広げない。

受入条件は、`npm ci`後の全依存auditでhigh・criticalが0件、production audit成功、互換性テスト・lint・typecheck・既存テスト・build成功。修正版のない脆弱性を例外登録したり、audit対象から除外したりして解消扱いにしない。

> 最終検証: 2026-10-15 — 全依存監査の期限付き例外スキーマ・推移依存への適用・期限切れの拒否をテストで照合。台帳は空で、実際の例外は追加していない。

全依存の監査は`npm run audit:all`で行う。`scripts/dependency-audit-exceptions.json`にはアドバイザリID・理由・期限（JSTの日末）・追跡Issue・人の明示承認へのリンクを必須とする。未登録・期限切れ・形式不正・分類できないhigh/criticalは失敗させる。推移依存も根本のアドバイザリ単位で判定し、別のアドバイザリまで一括免除しない。npm取得失敗やJSON不正を脆弱性0件として扱わない。

今回の台帳は空。仕組みの追加自体は脆弱性の使用許可ではなく、将来の実例外の登録にはAGENTS.mdとの整合と人の明示承認を別途確認する。例外中は修正済みと表示せず、修正版採用後に台帳から削除する。本番依存の監査は別途従来どおり実行する。

2026-11-18 に初めての例外を登録した（[#224](https://github.com/yukiworkspace/EleKnowledge-AI/issues/224)）。修正版のない `picomatch` の GHSA-fc5q-39xc-vjpf（high）で、期限は 2026-12-18。`eslint-config-next` 経由の開発用の依存で、本番の依存監査には含まれない。同じ時に登録した `minimatch` の GHSA-g3hv-75wg-m249 は、typescript-eslint 8.73.0 と glob 14.0.6 で minimatch 11 系になり解消したため台帳から外した。picomatch は修正版が出たら依存を更新し、台帳から外す。

> 最終検証: 2026-11-24 — GitHub の脆弱性情報（GHSA-fc5q-39xc-vjpf）と `npm run audit:all` の結果を照合

2026-11-24 に picomatch の例外を台帳から外した。GHSA-fc5q-39xc-vjpf は 2026-11-18 に取り下げられており（GitHub の脆弱性情報の `withdrawn_at`）、`npm audit` は picomatch を検出しなくなった。依存の版は変えていない（picomatch は 4.0.7 のまま）。台帳は空で、`audit:all` は「未許可 0 件・期限付き例外 0 件」。例外を残したままにすると、期限（2026-12-18）を過ぎた日から、期限切れの記録として全 PR の監査が失敗する。

## 11. 変更履歴

- 2026-09-10 初版（issue #86 の P0 反映後）
- 2026-10-10 §8.1 を追加（chatlogs 日別 GSI への移行。issue #130。未デプロイ）

## 11. 法令チャットのdevelopプレリリース

> 最終検証: 2026-10-09 — #155 / #156、developコード、Amplify job 64、RAG有効化設定と実配信画面を照合。developカード表示と法令画面への遷移を確認。実費は今後確認。

法令チャットの反映・受入・計測・停止は[専用手順](legal-chat-prerelease.md)を参照する。フロントの公開フラグとバックエンドのdevゲートを別々に確認し、通常RAGのKB・モデル設定を保持する。追加同期・本番有効化・範囲拡大・削除は今回の試行反映に含めない。法令のe-Govリンクは`GET /rag/document`を通らないため、同APIのPDF閲覧数を法令原文の到達件数に流用しない。現在の集計で区別できない値は未計測として[確認記録](verification-2026-10-09-legal-chat-prerelease.md)へ残す。

## 2026-10-22の台帳追補

> 最終検証: 2026-10-22 — 保存証跡・PR回答・itai実施記録の文書照合。AWS操作なし。

10/20の110件の内訳（75＋19＋16）は[タグ運用記録](ops-cost-allocation-tags.md#2026-10-22の追補-110件の内訳)、法令KBの移行対象合意は[移行一覧](aws-migration-inventory.md#移行範囲の合意とitai検証資源2026-10-22)、後続のitai専用資源と検証境界は[マップ](aws-resource-map.md#itai専用検証環境の追補2026-10-22)を参照する。itaiブランチの実装・配備と、#195／developへの反映は分けて確認する。共有devの通常デプロイへitai専用資源を混ぜない。
