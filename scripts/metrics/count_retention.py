#!/usr/bin/env python3
"""#218 の「定着」の件数を metrics-<env> の日次行から数える読み取り専用スクリプト。

出典: metrics テーブルの日次行（scope=overall、metricDate=JST の YYYY-MM-DD）の userIds
（その日に質問した利用者の userId = Cognito sub。aggregator の aggregate_chat /
rag-function の get_caller_id と同じ値）。GSI scope-metricDate-index を Query で読む（Scan は使わない）。

数え方:
  - 初回利用日 = history-start 以降で最初に userIds に出た日
  - 対象 = 初回利用日が cohort 期間内の人（開発者＝admin グループを除く）
  - 定着 = 初回の翌日〜初回 + window-days 日の間に、別の日の利用がある
  - 判定できない = 定着していないが、窓の終わり（初回 + window-days 日）を含む非 partial の行がまだ無い人
  - 判定の対象 = 窓が終わった人（非 partial の行で窓の終わりまで読めた人）だけ。分子・分母とも同じ集合
  - 旧定義 = cohort 期間内に 2 日以上利用した人（docs/decisions-2026-11-12-issue-focus.md §9.1 と同じ数え方）

出力は件数だけ。利用者 ID・メール・名前は出力しない（ログにも出さない）。
AWS には読み取りだけを行う（DynamoDB Query、Cognito ListUsersInGroup、CloudFormation ListExports）。

使い方（社内ネットワーク / VPN 内、AWS SSO ログイン済みで実行）:
  aws sso login --profile <自分のプロファイル>
  python3 scripts/metrics/count_retention.py --env dev --profile <自分のプロファイル> \
      --cohort-from 2026-09-10 --cohort-to 2026-11-12
  python3 scripts/metrics/count_retention.py --env dev --profile <自分のプロファイル> \
      --cohort-from 2026-12-01 --cohort-to 2027-01-12 --judge
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Mapping

try:  # --help と純粋関数は boto3 が無くても動かす
    import boto3
    from boto3.dynamodb.conditions import Key
    from botocore.exceptions import (
        BotoCoreError,
        ClientError,
        ConnectTimeoutError,
        EndpointConnectionError,
        ReadTimeoutError,
    )
except ImportError:  # pragma: no cover - 社内 PC に boto3 が無い場合
    boto3 = None
    Key = None

    class BotoCoreError(Exception):
        pass

    class ClientError(Exception):
        response: dict = {}

    class ConnectTimeoutError(Exception):
        pass

    class EndpointConnectionError(Exception):
        pass

    class ReadTimeoutError(Exception):
        pass

JST = timezone(timedelta(hours=9))
DEFAULT_REGION = "ap-northeast-1"
DEFAULT_PROJECT = "EleKnowledge"
DEFAULT_HISTORY_START = "2026-09-10"
DEFAULT_WINDOW_DAYS = 14
ADMIN_GROUP = "admin"
INDEX_NAME = "scope-metricDate-index"
JUDGE_MIN_COHORT = 20  # 判定できる人（窓が終わった人）がこの人数に届くまで保留
JUDGE_CLOSE_RATE = 0.50  # 20 人中 10 人
JUDGE_CONTINUE_RATE = 0.35  # 20 人中 7 人
ENV_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,30}$")

EXPIRED_CODES = {"ExpiredToken", "ExpiredTokenException", "InvalidClientTokenId", "UnrecognizedClientException", "RequestExpired"}
ACCESS_DENIED_CODES = {"AccessDenied", "AccessDeniedException", "UnauthorizedOperation", "AuthorizationError"}
CREDENTIAL_ERROR_NAMES = {"NoCredentialsError", "TokenRetrievalError", "UnauthorizedSSOTokenError", "SSOTokenLoadError"}
NETWORK_ERRORS = (EndpointConnectionError, ConnectTimeoutError, ReadTimeoutError)

MSG_SSO = "認証が切れているか、認証情報がありません。aws sso login を実行してください。"
MSG_NETWORK = "社内ネットワーク/VPN から実行してください（社内ネットワーク外からは AWS に届きません）。"
MSG_ACCESS = "権限が足りません。社内ネットワーク/VPN から実行しているか確認し、権限が必要なら運用担当に相談してください。"


class LookupFailed(Exception):
    """User Pool ID を CloudFormation から引けなかった（利用者に伝えてよい固定文だけを入れる）。"""


# ----------------------------------------------------------------------------- 純粋関数
def activity_by_day(rows: Iterable[Mapping[str, Any]]) -> dict[date, frozenset[str]]:
    """日次行（metricDate が YYYY-MM-DD の行）から、その日に質問した利用者の集合を作る。時間帯別の行は除く。"""
    out: dict[date, frozenset[str]] = {}
    for row in rows:
        md = row.get("metricDate", "")
        if not isinstance(md, str) or len(md) != 10:
            continue
        out[date.fromisoformat(md)] = frozenset(row.get("userIds") or [])
    return out


def complete_days_of(rows: Iterable[Mapping[str, Any]]) -> frozenset[date]:
    """集計が終わっている日（partial=true でない日次行の日付）。窓が終わったかの判定に使う。"""
    out: set[date] = set()
    for row in rows:
        md = row.get("metricDate", "")
        if not isinstance(md, str) or len(md) != 10 or row.get("partial") is True:
            continue
        out.add(date.fromisoformat(md))
    return frozenset(out)


def first_use_dates(activity: Mapping[date, frozenset[str]], history_start: date) -> dict[str, date]:
    """history_start 以降で最初に userIds に出た日を利用者ごとに返す。"""
    first: dict[str, date] = {}
    for day in sorted(activity):
        if day < history_start:
            continue
        for uid in activity[day]:
            first.setdefault(uid, day)
    return first


def judge(determined: int, retained: int) -> str:
    """#218 の判定。窓が終わった人（determined）の中の定着の割合で判定する。

    20 人のときの境界は 10 人（50%）・7 人（35%）。20 人を超えても割合で見る。
    """
    if determined < JUDGE_MIN_COHORT:
        return f"判定保留（判定できる人 {determined} 人。20 人未満）"
    rate = retained / determined
    if rate >= JUDGE_CLOSE_RATE:
        return f"閉じる候補（{retained}/{determined} 人が定着。50% 以上）"
    if rate >= JUDGE_CONTINUE_RATE:
        return f"継続（{retained}/{determined} 人が定着。35% 以上 50% 未満）"
    return f"未達（{retained}/{determined} 人が定着。35% 未満）"


def build_report(
    activity: Mapping[date, frozenset[str]],
    *,
    admins: frozenset[str],
    history_start: date,
    cohort_from: date,
    cohort_to: date,
    window_days: int,
    complete_days: frozenset[date] | None = None,
) -> dict[str, Any]:
    """件数だけの集計結果を作る。利用者 ID は結果に含めない。

    complete_days は集計が終わっている日（partial でない行の日）。省略時は activity の全日を集計済みとみなす。
    窓の最終日の行が集計途中なら、翌日以降に確定した行があっても窓を閉じない。
    """
    first = first_use_dates(activity, history_start)
    days_of: dict[str, set[date]] = defaultdict(set)
    for day, users in activity.items():
        for uid in users:
            if uid not in admins:
                days_of[uid].add(day)
    last_read = max(activity) if activity else None
    complete = frozenset(activity) if complete_days is None else complete_days
    last_complete = max(complete) if complete else None

    cohort = [uid for uid, day in first.items() if cohort_from <= day <= cohort_to and uid not in admins]
    retained = 0
    undetermined = 0
    judged_size = 0
    judged_retained = 0
    for uid in cohort:
        start = first[uid]
        end = start + timedelta(days=window_days)
        # 最終日の行がない場合は従来どおり、後日の確定行で判定できる。
        finished = (
            last_complete is not None
            and last_complete >= end
            and (end not in activity or end in complete)
        )
        is_retained = any(start < d <= end for d in days_of[uid])
        if is_retained:
            retained += 1
        elif not finished:
            undetermined += 1
        if finished:
            judged_size += 1
            if is_retained:
                judged_retained += 1

    old_definition = sum(
        1 for uid in cohort
        if len({d for d in days_of[uid] if cohort_from <= d <= cohort_to}) >= 2
    )

    read_days = sorted(d for d in activity if d >= history_start)
    missing: list[str] = []
    if last_read is not None and last_read >= history_start:
        span = (last_read - history_start).days + 1
        missing = [
            (history_start + timedelta(days=i)).isoformat()
            for i in range(span)
            if (history_start + timedelta(days=i)) not in activity
        ]

    cohort_size = len(cohort)
    return {
        "historyStart": history_start.isoformat(),
        "cohortFrom": cohort_from.isoformat(),
        "cohortTo": cohort_to.isoformat(),
        "windowDays": window_days,
        "cohortSize": cohort_size,
        "retained": retained,
        "retentionRate": round(retained / cohort_size * 100, 1) if cohort_size else None,
        "undetermined": undetermined,
        "judgedCohortSize": judged_size,
        "judgedRetained": judged_retained,
        "oldDefinitionTwoDays": old_definition,
        "excludedDeveloperCount": len({u for users in activity.values() for u in users} & admins),
        "daysRead": len(read_days),
        "lastReadDate": last_read.isoformat() if last_read else None,
        "missingDays": missing,
        "judge": judge(judged_size, judged_retained),
    }


def format_text(report: Mapping[str, Any], *, show_judge: bool) -> str:
    rate = "-" if report["retentionRate"] is None else f"{report['retentionRate']}%"
    lines = [
        f"#218 定着（JST）: 初回利用 {report['cohortFrom']}〜{report['cohortTo']}、窓 {report['windowDays']} 日",
        f"  対象人数（開発者を除く）: {report['cohortSize']}",
        f"  定着人数: {report['retained']}",
        f"  定着率: {rate}",
        f"  判定できない人数: {report['undetermined']}（最後に読めた日 {report['lastReadDate'] or '-'} までに窓が終わっていない）",
        f"  旧定義（期間内に 2 日以上）: {report['oldDefinitionTwoDays']}",
        f"  開発者として除いた人数: {report['excludedDeveloperCount']}",
        f"  読んだ日数: {report['daysRead']}（履歴開始 {report['historyStart']}）",
        f"  日次行が無い日: {len(report['missingDays'])}件 {', '.join(report['missingDays']) or 'なし'}",
    ]
    if show_judge:
        lines.append(f"  判定: {report['judge']}")
    return "\n".join(lines)


# ----------------------------------------------------------------------------- AWS 呼び出し
def query_overall_rows(table: Any, lo: str, hi: str) -> list[dict[str, Any]]:
    """scope-metricDate-index を scope=overall と metricDate の範囲で Query する。1MB 超は LastEvaluatedKey をたどる。"""
    items: list[dict[str, Any]] = []
    kwargs: dict[str, Any] = {
        "IndexName": INDEX_NAME,
        "KeyConditionExpression": Key("scope").eq("overall") & Key("metricDate").between(lo, hi),
    }
    while True:
        resp = table.query(**kwargs)
        items.extend(resp.get("Items", []))
        last_key = resp.get("LastEvaluatedKey")
        if not last_key:
            return items
        kwargs["ExclusiveStartKey"] = last_key


def list_admin_subs(cognito: Any, pool_id: str) -> frozenset[str]:
    """admin グループの利用者の sub を集める（ページングあり）。"""
    subs: set[str] = set()
    kwargs: dict[str, Any] = {"UserPoolId": pool_id, "GroupName": ADMIN_GROUP}
    while True:
        resp = cognito.list_users_in_group(**kwargs)
        for user in resp.get("Users", []):
            for attr in user.get("Attributes", []):
                if attr.get("Name") == "sub" and attr.get("Value"):
                    subs.add(attr["Value"])
        token = resp.get("NextToken")
        if not token:
            return frozenset(subs)
        kwargs["NextToken"] = token


def resolve_user_pool_id(cloudformation: Any, env: str, project: str) -> str:
    """CloudFormation の Export（<project>-<env>-CognitoUserPoolId）から User Pool ID を引く。値は直書きしない。"""
    name = f"{project}-{env}-CognitoUserPoolId"
    kwargs: dict[str, Any] = {}
    while True:
        resp = cloudformation.list_exports(**kwargs)
        for export in resp.get("Exports", []):
            if export.get("Name") == name and export.get("Value"):
                return export["Value"]
        token = resp.get("NextToken")
        if not token:
            raise LookupFailed(
                f"CloudFormation Export {name} が見つかりません。"
                "--env と --project を確認し、対象環境の User Pool ID の Export が作成されていることを確認してください。"
            )
        kwargs["NextToken"] = token


def describe_aws_error(error: Exception) -> str:
    """利用者に見せる案内文。スタックトレースや AWS の応答本文（ID を含み得る）は出さない。"""
    if isinstance(error, LookupFailed):
        return str(error)
    if isinstance(error, ClientError):
        code = (error.response or {}).get("Error", {}).get("Code", "")
        if code in EXPIRED_CODES:
            return MSG_SSO
        if code in ACCESS_DENIED_CODES:
            return f"{MSG_ACCESS}\n{MSG_NETWORK}"
        if code == "ResourceNotFoundException":
            return "テーブルまたは GSI が見つかりません。--env を確認してください。"
        return "AWS の呼び出しに失敗しました（応答の詳細は表示しません）。"
    if type(error).__name__ in CREDENTIAL_ERROR_NAMES:
        return MSG_SSO
    if isinstance(error, NETWORK_ERRORS):
        return MSG_NETWORK
    return "AWS の呼び出しに失敗しました（応答の詳細は表示しません）。"


def today_jst() -> date:
    return datetime.now(JST).date()


# ----------------------------------------------------------------------------- CLI
def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="#218 の定着の件数を metrics の日次行から数える（読み取り専用）。")
    parser.add_argument("--env", default="dev", help="環境名（既定 dev）。テーブルは metrics-<env>")
    parser.add_argument("--profile", default=None, help="AWS プロファイル（省略時は AWS_PROFILE など既定の認証情報）")
    parser.add_argument("--region", default=DEFAULT_REGION, help=f"リージョン（既定 {DEFAULT_REGION}）")
    parser.add_argument("--project", default=DEFAULT_PROJECT, help="CloudFormation Export 名の接頭辞（既定 EleKnowledge）")
    parser.add_argument("--history-start", default=DEFAULT_HISTORY_START, help="初回利用日を決めるために読む最初の日（YYYY-MM-DD）")
    parser.add_argument("--cohort-from", default=None, help="初回利用日の下限（既定は --history-start）")
    parser.add_argument("--cohort-to", default=None, help="初回利用日の上限（既定は今日 JST）")
    parser.add_argument("--window-days", type=int, default=DEFAULT_WINDOW_DAYS, help="定着を見る日数（既定 14）")
    parser.add_argument("--user-pool-id", default=None, help="Cognito User Pool ID（省略時は CloudFormation の Export から引く。--env の Export と一致しないとエラー）")
    parser.add_argument("--no-exclude-admin", action="store_true", help="開発者（admin グループ）を除外しない")
    parser.add_argument("--judge", action="store_true", help="#218 の判定を表示する")
    parser.add_argument("--json", action="store_true", help="件数を JSON で出す（ID は含まない）")
    args = parser.parse_args(argv)
    if not ENV_PATTERN.match(args.env):
        parser.error("--env は英小文字・数字・ハイフンで指定してください")
    if args.window_days < 1:
        parser.error("--window-days は 1 以上にしてください")
    return args


def run(args: argparse.Namespace, *, session_factory: Callable[..., Any] | None = None) -> dict[str, Any]:
    if session_factory is None:
        if boto3 is None:
            raise LookupFailed("boto3 が入っていません。pip install boto3 を実行してください。")
        session_factory = boto3.Session
    history_start = date.fromisoformat(args.history_start)
    today = today_jst()
    cohort_from = date.fromisoformat(args.cohort_from) if args.cohort_from else history_start
    cohort_to = date.fromisoformat(args.cohort_to) if args.cohort_to else today
    if not (history_start <= cohort_from <= cohort_to):
        raise SystemExit("日付の順序が不正です: --history-start <= --cohort-from <= --cohort-to にしてください")

    session = session_factory(profile_name=args.profile, region_name=args.region)
    table = session.resource("dynamodb").Table(f"metrics-{args.env}")
    rows = query_overall_rows(table, history_start.isoformat(), today.isoformat())

    admins: frozenset[str] = frozenset()
    if not args.no_exclude_admin:
        env_pool_id = resolve_user_pool_id(session.client("cloudformation"), args.env, args.project)
        if args.user_pool_id and args.user_pool_id != env_pool_id:
            raise LookupFailed(
                f"--user-pool-id が --env {args.env} の User Pool と一致しません。"
                "環境（--env）と User Pool の指定を確認してください。"
            )
        admins = list_admin_subs(session.client("cognito-idp"), env_pool_id)

    return build_report(
        activity_by_day(rows),
        admins=admins,
        history_start=history_start,
        cohort_from=cohort_from,
        cohort_to=cohort_to,
        window_days=args.window_days,
        complete_days=complete_days_of(rows),
    )


def main(argv: list[str] | None = None, *, session_factory: Callable[..., Any] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run(args, session_factory=session_factory)
    except (ClientError, BotoCoreError, LookupFailed) as error:
        print(describe_aws_error(error), file=sys.stderr)
        return 1
    if args.json:
        payload = dict(report)
        if not args.judge:
            payload.pop("judge", None)
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(format_text(report, show_judge=args.judge))
    return 0


if __name__ == "__main__":
    sys.exit(main())
