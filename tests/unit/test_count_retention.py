"""scripts/metrics/count_retention.py: #218 の定着の件数（純粋関数、ページング、AWS エラーの案内）。

AWS には接続しない。DynamoDB / Cognito / CloudFormation / Session は偽物に置き換える。
利用者 ID は出力に含まれないことも確かめる。
"""
import importlib.util
import io
import json
import os
from contextlib import redirect_stderr
from datetime import date, timedelta

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def _load():
    path = os.path.join(ROOT, "scripts", "metrics", "count_retention.py")
    spec = importlib.util.spec_from_file_location("count_retention", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cr = _load()

D = date.fromisoformat
START = D("2026-09-10")


def _activity(by_day):
    """{'2026-09-10': ['a', 'b'], ...} を activity_by_day の入力（日次行）に変換する。"""
    rows = [{"metricDate": d, "scope": "overall", "userIds": users} for d, users in by_day.items()]
    return cr.activity_by_day(rows)


def _report(by_day, *, admins=frozenset(), cohort_from="2026-09-10", cohort_to="2026-11-12", window=14):
    return cr.build_report(
        _activity(by_day),
        admins=frozenset(admins),
        history_start=START,
        cohort_from=D(cohort_from),
        cohort_to=D(cohort_to),
        window_days=window,
    )


# ----------------------------------------------------------------------------- 初回利用日
def test_first_use_is_earliest_day_in_history():
    activity = _activity({"2026-09-10": ["a"], "2026-09-12": ["a", "b"], "2026-09-11": ["b"]})
    first = cr.first_use_dates(activity, START)
    assert first == {"a": D("2026-09-10"), "b": D("2026-09-11")}


def test_days_before_history_start_are_ignored_for_first_use():
    activity = _activity({"2026-09-09": ["a"], "2026-09-10": ["a"]})
    first = cr.first_use_dates(activity, START)
    assert first["a"] == D("2026-09-10")


def test_hourly_rows_are_not_daily_activity():
    rows = [
        {"metricDate": "2026-09-10", "scope": "overall", "userIds": ["a"]},
        {"metricDate": "2026-09-10T09", "scope": "hourly", "userIds": ["z"]},
    ]
    activity = cr.activity_by_day(rows)
    assert list(activity) == [D("2026-09-10")]
    assert "z" not in activity[D("2026-09-10")]


# ----------------------------------------------------------------------------- cohort と 14 日の境界
def test_cohort_excludes_users_first_used_outside_cohort_period():
    report = _report(
        {"2026-09-10": ["early"], "2026-10-01": ["in"], "2026-11-20": ["late"]},
        cohort_from="2026-10-01", cohort_to="2026-11-12",
    )
    assert report["cohortSize"] == 1


def test_retention_window_boundary_is_inclusive_at_14_days():
    # 初回 10/01。10/15（+14 日）の利用は定着、10/16（+15 日）は定着に入らない
    inside = _report({"2026-10-01": ["a"], "2026-10-15": ["a"]}, cohort_from="2026-10-01", cohort_to="2026-10-01")
    outside = _report({"2026-10-01": ["a"], "2026-10-16": ["a"]}, cohort_from="2026-10-01", cohort_to="2026-10-01")
    assert inside["retained"] == 1
    assert outside["retained"] == 0


def test_same_day_return_is_not_retention():
    report = _report({"2026-10-01": ["a"]}, cohort_from="2026-10-01", cohort_to="2026-10-01")
    assert report["retained"] == 0


def test_undetermined_when_window_not_yet_elapsed_and_no_return():
    # 最後に読めた日 10/05、初回 10/01 の窓は 10/15 まで。まだ判定できない
    report = _report({"2026-10-01": ["a"], "2026-10-05": ["b"]}, cohort_from="2026-10-01", cohort_to="2026-10-01")
    assert report["undetermined"] == 1
    assert report["retained"] == 0


def test_not_undetermined_when_window_elapsed_without_return():
    activity = {"2026-10-01": ["a"], "2026-10-20": ["b"]}
    report = _report(activity, cohort_from="2026-10-01", cohort_to="2026-10-01")
    assert report["undetermined"] == 0
    assert report["retained"] == 0


def test_return_counts_as_retained_even_if_window_not_fully_read():
    # 窓の途中でも 2 日目が見えていれば定着（判定できない扱いにしない）
    report = _report({"2026-10-01": ["a"], "2026-10-03": ["a"], "2026-10-05": ["b"]},
                     cohort_from="2026-10-01", cohort_to="2026-10-01")
    assert report["retained"] == 1
    assert report["undetermined"] == 0


# ----------------------------------------------------------------------------- 開発者の除外・旧定義
def test_admin_is_excluded_from_cohort_and_counted_separately():
    report = _report({"2026-10-01": ["dev", "u"], "2026-10-02": ["dev", "u"]},
                     admins={"dev"}, cohort_from="2026-10-01", cohort_to="2026-10-02")
    assert report["cohortSize"] == 1
    assert report["excludedDeveloperCount"] == 1


def test_old_definition_counts_two_or_more_days_inside_cohort():
    report = _report(
        {"2026-10-01": ["a", "b"], "2026-10-02": ["a"], "2026-10-03": ["b"]},
        cohort_from="2026-10-01", cohort_to="2026-10-03",
    )
    # a は 10/01 と 10/02、b は 10/01 と 10/03 で、どちらも 2 日以上
    assert report["oldDefinitionTwoDays"] == 2


def test_old_definition_ignores_days_outside_cohort_period():
    report = _report(
        {"2026-09-10": ["a"], "2026-10-01": ["a"]},
        cohort_from="2026-10-01", cohort_to="2026-10-31",
    )
    assert report["oldDefinitionTwoDays"] == 0


def test_missing_days_are_listed_up_to_last_read_day():
    report = _report({"2026-09-10": ["a"], "2026-09-12": ["a"]}, cohort_from="2026-09-10", cohort_to="2026-09-12")
    assert report["missingDays"] == ["2026-09-11"]
    assert report["daysRead"] == 2
    assert report["lastReadDate"] == "2026-09-12"


# ----------------------------------------------------------------------------- 判定の境界
@pytest.mark.parametrize(
    "cohort_size, retained, expected",
    [
        (19, 10, "判定保留"),
        (20, 6, "未達"),
        (20, 7, "継続"),
        (20, 9, "継続"),
        (20, 10, "閉じる候補"),
        (40, 10, "未達"),
        (40, 14, "継続"),
        (40, 20, "閉じる候補"),
    ],
)
def test_judge_boundaries(cohort_size, retained, expected):
    assert cr.judge(cohort_size, retained).startswith(expected)


def test_judge_boundary_six_is_not_reached_vs_seven_continue():
    assert "未達" in cr.judge(20, 6)
    assert "継続" in cr.judge(20, 7)


def test_judge_excludes_undetermined_from_denominator():
    """窓が終わっていない人は分母に入れない（20 人中 3 人が未判定なら 17 人で保留）。"""
    base = date(2026, 10, 1)
    activity = {base: frozenset(f"u{i}" for i in range(20)), base + timedelta(days=30): frozenset(f"u{i}" for i in range(10))}
    late = base + timedelta(days=29)
    activity[late] = frozenset({"late1", "late2", "late3"})
    report = cr.build_report(activity, admins=frozenset(), history_start=base, cohort_from=base,
                             cohort_to=late, window_days=14)
    assert report["cohortSize"] == 23
    assert report["undetermined"] == 3
    assert report["judge"].startswith("未達")  # u0..u9 は 30 日後で窓の外。20 人中 0 人


# ----------------------------------------------------------------------------- 出力に ID を含めない
SECRET_IDS = ["sub-secret-aaa-111", "sub-secret-bbb-222", "dev-secret-ccc-333"]


def test_report_and_text_output_contain_no_user_ids():
    report = _report(
        {"2026-10-01": [SECRET_IDS[0], SECRET_IDS[1]], "2026-10-03": [SECRET_IDS[0]], "2026-10-02": [SECRET_IDS[2]]},
        admins={SECRET_IDS[2]}, cohort_from="2026-10-01", cohort_to="2026-10-03",
    )
    text = cr.format_text(report, show_judge=True)
    dumped = json.dumps(report, ensure_ascii=False)
    for secret in SECRET_IDS:
        assert secret not in text
        assert secret not in dumped


# ----------------------------------------------------------------------------- ページング（偽クライアント）
class FakeTable:
    def __init__(self, pages):
        self.pages = pages
        self.calls = []

    def query(self, **kwargs):
        self.calls.append(kwargs)
        index = 0 if "ExclusiveStartKey" not in kwargs else kwargs["ExclusiveStartKey"]["page"]
        page = self.pages[index]
        resp = {"Items": page}
        if index + 1 < len(self.pages):
            resp["LastEvaluatedKey"] = {"page": index + 1}
        return resp


def test_query_follows_last_evaluated_key_and_uses_gsi():
    table = FakeTable([
        [{"metricDate": "2026-09-10", "scope": "overall", "userIds": ["a"]}],
        [{"metricDate": "2026-09-11", "scope": "overall", "userIds": ["b"]}],
    ])
    items = cr.query_overall_rows(table, "2026-09-10", "2026-09-11")
    assert [i["metricDate"] for i in items] == ["2026-09-10", "2026-09-11"]
    assert len(table.calls) == 2
    assert table.calls[0]["IndexName"] == "scope-metricDate-index"
    assert "ExclusiveStartKey" in table.calls[1]


class FakeCognito:
    def __init__(self, pages):
        self.pages = pages
        self.calls = []

    def list_users_in_group(self, **kwargs):
        self.calls.append(kwargs)
        index = 0 if "NextToken" not in kwargs else int(kwargs["NextToken"])
        resp = {"Users": self.pages[index]}
        if index + 1 < len(self.pages):
            resp["NextToken"] = str(index + 1)
        return resp


def test_admin_subs_are_collected_across_pages():
    cognito = FakeCognito([
        [{"Username": "x", "Attributes": [{"Name": "sub", "Value": "s1"}, {"Name": "email", "Value": "e"}]}],
        [{"Username": "y", "Attributes": [{"Name": "sub", "Value": "s2"}]}],
    ])
    subs = cr.list_admin_subs(cognito, "pool-x")
    assert subs == frozenset({"s1", "s2"})
    assert cognito.calls[0]["GroupName"] == "admin"


class FakeCfn:
    def __init__(self, exports):
        self.exports = exports

    def list_exports(self, **kwargs):
        return {"Exports": self.exports}


def test_user_pool_id_comes_from_export_not_hardcoded():
    cfn = FakeCfn([{"Name": "EleKnowledge-dev-CognitoUserPoolId", "Value": "pool-from-export"}])
    assert cr.resolve_user_pool_id(cfn, "dev", "EleKnowledge") == "pool-from-export"


def test_user_pool_id_missing_export_gives_guidance():
    with pytest.raises(cr.LookupFailed) as info:
        cr.resolve_user_pool_id(FakeCfn([]), "dev", "EleKnowledge")
    message = str(info.value)
    assert "--env" in message and "--project" in message and "Export" in message
    assert "--user-pool-id" not in message


# ----------------------------------------------------------------------------- main とエラー案内（偽 Session）
class FakeSession:
    def __init__(self, rows, cognito=None, cfn=None, error=None):
        self.table = FakeTable([rows])
        self.cognito = cognito or FakeCognito([[]])
        self.cfn = cfn or FakeCfn([{"Name": "EleKnowledge-dev-CognitoUserPoolId", "Value": "pool-x"}])
        self.error = error
        self.table_names = []

    def resource(self, name):
        session = self

        class Res:
            def Table(self, table_name):
                session.table_names.append(table_name)
                if session.error:
                    raise session.error
                return session.table

        return Res()

    def client(self, name):
        return {"cognito-idp": self.cognito, "cloudformation": self.cfn}[name]


def _factory(session):
    def make(**_kwargs):
        return session
    return make


def test_explicit_pool_cannot_bypass_missing_export(monkeypatch):
    session = FakeSession([], cfn=FakeCfn([]))
    args = cr.parse_args(["--env", "prd", "--project", "Other", "--user-pool-id", "pool-private"])
    monkeypatch.setattr(cr, "list_admin_subs", lambda *_: pytest.fail("Cognito must not be called"))

    with pytest.raises(cr.LookupFailed) as info:
        cr.run(args, session_factory=_factory(session))

    message = str(info.value)
    assert "Other-prd-CognitoUserPoolId" in message
    assert "--env" in message and "--project" in message
    assert "pool-private" not in message


def _client_error(code):
    return ClientError({"Error": {"Code": code, "Message": "arn:aws:dynamodb:...:123456789012 secret"}}, "Query")


def test_main_outputs_counts_only_and_uses_metrics_env_table(capsys):
    rows = [
        {"metricDate": "2026-10-01", "scope": "overall", "userIds": ["dev-sub", "u1"]},
        {"metricDate": "2026-10-02", "scope": "overall", "userIds": ["u1"]},
    ]
    session = FakeSession(rows, cognito=FakeCognito([[{"Username": "d", "Attributes": [{"Name": "sub", "Value": "dev-sub"}]}]]))
    code = cr.main(["--env", "dev", "--cohort-from", "2026-10-01", "--cohort-to", "2026-10-02", "--judge"],
                   session_factory=_factory(session))
    out = capsys.readouterr().out
    assert code == 0
    assert session.table_names == ["metrics-dev"]
    assert "dev-sub" not in out and "u1" not in out
    assert "定着人数: 1" in out
    assert "判定" in out


def test_main_json_has_counts_and_no_ids(capsys):
    rows = [{"metricDate": "2026-10-01", "scope": "overall", "userIds": ["u1"]}]
    session = FakeSession(rows)
    assert cr.main(["--json", "--no-exclude-admin", "--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"],
                   session_factory=_factory(session)) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["cohortSize"] == 1
    assert "u1" not in json.dumps(payload)
    assert "judge" not in payload


def test_access_denied_points_to_network_and_no_traceback(capsys):
    session = FakeSession([], error=_client_error("AccessDenied"))
    err = io.StringIO()
    with redirect_stderr(err):
        code = cr.main(["--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"], session_factory=_factory(session))
    assert code == 1
    message = err.getvalue()
    assert "社内ネットワーク/VPN" in message
    assert "Traceback" not in message
    assert "123456789012" not in message


def test_expired_token_points_to_sso_login():
    session = FakeSession([], error=_client_error("ExpiredTokenException"))
    err = io.StringIO()
    with redirect_stderr(err):
        code = cr.main(["--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"], session_factory=_factory(session))
    assert code == 1
    assert "aws sso login" in err.getvalue()


def test_network_error_points_to_vpn():
    session = FakeSession([], error=EndpointConnectionError(endpoint_url="https://dynamodb.example"))
    err = io.StringIO()
    with redirect_stderr(err):
        code = cr.main(["--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"], session_factory=_factory(session))
    assert code == 1
    assert "VPN" in err.getvalue()


def test_invalid_env_is_rejected():
    with pytest.raises(SystemExit):
        cr.parse_args(["--env", "dev; rm"])


# ----------------------------------------------------------------------------- #295 6〜8（Codex 指摘の再現）
def test_judge_is_held_when_finished_windows_are_under_20_even_if_unfinished_retainer_fills_denominator():
    """#295-6: 窓が終わった人が 19 人しかいないのに、窓が終わっていない定着者 1 人で 20 人に数えて判定してしまう。"""
    activity = {D("2026-10-01"): frozenset(f"u{i}" for i in range(19))}
    activity[D("2026-10-14")] = frozenset({"r"})  # 初回 10/14（窓の終わり 10/28 はまだ来ていない）
    activity[D("2026-10-15")] = frozenset({"r"})
    activity[D("2026-10-20")] = frozenset({"u0"})
    report = cr.build_report(activity, admins=frozenset(), history_start=D("2026-10-01"),
                             cohort_from=D("2026-10-01"), cohort_to=D("2026-10-20"), window_days=14)
    assert report["judge"].startswith("判定保留")
    assert report["judgedCohortSize"] == 19


def test_partial_row_on_window_end_does_not_make_non_returner_judged():
    """#295-7: 窓の終わり（10/15）の行が partial=true（集計途中）のとき、非返却者を『窓が終わった』と判定してはいけない。"""
    rows = [
        {"metricDate": "2026-10-01", "scope": "overall", "userIds": ["a"]},
        {"metricDate": "2026-10-15", "scope": "overall", "userIds": ["b"], "partial": True},
    ]
    session = FakeSession(rows)
    args = cr.parse_args(["--no-exclude-admin", "--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"])
    report = cr.run(args, session_factory=_factory(session))
    assert report["undetermined"] == 1
    assert report["judgedCohortSize"] == 0


def test_complete_row_after_partial_window_end_does_not_make_non_returner_judged():
    """翌日の集計が確定しても、最終日が集計途中なら再利用のない人は未判定（#295 項目33）。"""
    rows = [
        {"metricDate": "2026-10-01", "scope": "overall", "userIds": ["a"]},
        {"metricDate": "2026-10-15", "scope": "overall", "userIds": ["b"], "partial": True},
        {"metricDate": "2026-10-16", "scope": "overall", "userIds": ["b"]},
    ]
    session = FakeSession(rows)
    args = cr.parse_args(["--no-exclude-admin", "--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"])
    report = cr.run(args, session_factory=_factory(session))
    assert report["undetermined"] == 1
    assert report["judgedCohortSize"] == 0
    assert report["judgedRetained"] == 0


def test_build_report_uses_existing_complete_days_api_for_partial_window_end():
    """直接集計するときも、最終日が未確定の人は判定の分子・分母から外す。"""
    base = D("2026-10-01")
    window_end = D("2026-10-15")
    later = D("2026-10-16")
    activity = {
        base: frozenset({"returned", "not_returned"}),
        D("2026-10-03"): frozenset({"returned"}),
        window_end: frozenset({"other"}),  # activity 行はあるが partial のため complete_days には含まない
        later: frozenset({"other"}),
    }
    report = cr.build_report(
        activity,
        admins=frozenset(),
        history_start=base,
        cohort_from=base,
        cohort_to=base,
        window_days=14,
        complete_days=frozenset({base, D("2026-10-03"), later}),
    )
    assert report["cohortSize"] == 2
    assert report["retained"] == 1
    assert report["undetermined"] == 1
    assert report["judgedCohortSize"] == 0
    assert report["judgedRetained"] == 0


def test_prd_env_with_dev_user_pool_id_is_rejected():
    """#295-8: --env prd に dev の User Pool ID を渡しても止まらず、prd の admin を除外できないまま集計していた。"""
    session = FakeSession([], cfn=FakeCfn([{"Name": "EleKnowledge-prd-CognitoUserPoolId", "Value": "pool-prd"}]))
    args = cr.parse_args(["--env", "prd", "--user-pool-id", "pool-dev",
                          "--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"])
    with pytest.raises(cr.LookupFailed) as info:
        cr.run(args, session_factory=_factory(session))
    assert "--env" in str(info.value)
    assert "pool-dev" not in str(info.value)


def test_main_returns_nonzero_and_prints_guidance_on_env_pool_mismatch():
    session = FakeSession([], cfn=FakeCfn([{"Name": "EleKnowledge-prd-CognitoUserPoolId", "Value": "pool-prd"}]))
    err = io.StringIO()
    with redirect_stderr(err):
        code = cr.main(["--env", "prd", "--user-pool-id", "pool-dev",
                        "--cohort-from", "2026-10-01", "--cohort-to", "2026-10-01"],
                       session_factory=_factory(session))
    assert code == 1
    assert "一致しません" in err.getvalue()
    assert "pool-dev" not in err.getvalue() and "pool-prd" not in err.getvalue()
