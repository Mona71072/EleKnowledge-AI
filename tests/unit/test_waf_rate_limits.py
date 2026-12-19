"""WAF の利用者ごとの回数の上限（security-waf-template.yaml）の形を確かめる。

背景（2026-12-19）:
    上限を「全 API の合計で 5 分 300 回」の 1 本から、API ごとの 6 本と全体の合計 1 本に分けた。
    あわせて、アラーム 2 本が値の入らない時系列を見ていたのを直した（WebACL の区分にメトリクス名を
    指定していた。CloudWatch に出ている区分は WebACL の名前）。

決まり:
    - 上限のルールは、利用者（Authorization ヘッダー）ごとに数え、超えたら 429 を独自の本文と CORS のヘッダー付きで返す
    - 上限のルールは IP 許可（Allow）より前、全体の合計は上限のルールの最後
    - API ごとのルールは、Host ヘッダーの先頭を、その API の ID のパラメータで見分ける
    - 「質問の送信」と「RAG API のほか」は、同じ条件の表と裏（どちらにも入らない・両方に入るリクエストが無い）
    - P2 のアラームは、上限のルールを全部足して見る（ルールを足してアラームに足し忘れると落ちる）
    - P1 のアラームは、IP 制限（既定の動作）で止めた分だけを見る（429 の分を含む Rule=ALL を使わない）
    - アラームの WebACL の区分は WebACL の名前、Rule の区分は実際にあるメトリクス名
"""
import re

import pytest

from test_iam_function_permissions import _template

# 2026-12-19 に itai が決めた値（1 人ごと・1 分）: {ルールの名前: (上限のパラメータ, 既定値, 見分ける API の ID のパラメータ)}
EXPECTED = {
    "PerUserRateLimitQuestion": ("PerUserLimitQuestion", 10, "RagApiId"),
    "PerUserRateLimitRagOther": ("PerUserLimitRagOther", 20, "RagApiId"),
    "PerUserRateLimitChat": ("PerUserLimitChat", 40, "ChatApiId"),
    "PerUserRateLimitApp": ("PerUserLimitApp", 20, "AppApiId"),
    "PerUserRateLimitTroubleshooting": ("PerUserLimitTroubleshooting", 20, "TroubleshootingApiId"),
    "PerUserRateLimitMaterials": ("PerUserLimitMaterials", 60, "MaterialsApiId"),
    "PerUserRateLimit": ("PerUserLimitTotal", 100, None),
}
TOTAL = "PerUserRateLimit"
BLOCK_429 = {"Block": {"CustomResponse": {
    "ResponseCode": 429,
    "CustomResponseBodyKey": "TooManyRequests",
    "ResponseHeaders": [{"Name": "Access-Control-Allow-Origin", "Value": "*"}],
}}}
QUESTION_CONDITIONS = [
    {"ByteMatchStatement": {
        "SearchString": "POST", "FieldToMatch": {"Method": {}}, "PositionalConstraint": "EXACTLY",
        "TextTransformations": [{"Priority": 0, "Type": "NONE"}]}},
    {"RegexMatchStatement": {
        "RegexString": "/rag/query(/stream)?/?$", "FieldToMatch": {"UriPath": {}},
        "TextTransformations": [{"Priority": 0, "Type": "URL_DECODE"}]}},
]


def _host(api_param):
    return {"ByteMatchStatement": {
        "SearchString": f"${{{api_param}}}.execute-api.",
        "FieldToMatch": {"SingleHeader": {"Name": "host"}},
        "PositionalConstraint": "STARTS_WITH",
        "TextTransformations": [{"Priority": 0, "Type": "LOWERCASE"}]}}


@pytest.fixture(scope="module")
def template():
    return _template("security-waf-template.yaml")


@pytest.fixture(scope="module")
def acl(template):
    return template["Resources"]["RegionalWebAcl"]["Properties"]


@pytest.fixture(scope="module")
def rate_rules(acl):
    return {rule["Name"]: rule for rule in acl["Rules"] if "RateBasedStatement" in rule["Statement"]}


def _rate(rule):
    return rule["Statement"]["RateBasedStatement"]


def test_rate_rules_are_the_agreed_set_with_the_agreed_defaults(template, rate_rules):
    assert set(rate_rules) == set(EXPECTED)
    params = template["Parameters"]
    for name, (limit_param, default, _) in EXPECTED.items():
        assert _rate(rate_rules[name])["Limit"] == limit_param, name
        assert params[limit_param]["Default"] == default, name
        # WAF が受け付ける上限の下限は 10
        assert params[limit_param]["MinValue"] == 10, name
    # 配備済みのスタックに残る前の値（300）を引き継がないよう、前の名前のパラメータは置かない
    assert "PerUserRateLimit" not in params
    assert params["PerUserRateWindowSec"]["Default"] == 60
    assert params["PerUserRateWindowSec"]["AllowedValues"] == [60, 120, 300, 600]


def test_rate_rules_count_per_user_and_answer_429(rate_rules):
    for name, rule in rate_rules.items():
        rate = _rate(rule)
        assert rate["AggregateKeyType"] == "CUSTOM_KEYS", name
        assert rate["CustomKeys"] == [{"Header": {
            "Name": "authorization", "TextTransformations": [{"Priority": 0, "Type": "NONE"}]}}], name
        assert rate["EvaluationWindowSec"] == "PerUserRateWindowSec", name
        assert rule["Action"] == BLOCK_429, name
        assert rule["VisibilityConfig"]["MetricName"] == f"EleKnowledge{name}", name


def test_rate_rules_run_before_the_ip_allow_rule_and_the_total_runs_last(acl, rate_rules):
    priorities = [rule["Priority"] for rule in acl["Rules"]]
    assert len(set(priorities)) == len(priorities)
    metric_names = [rule["VisibilityConfig"]["MetricName"] for rule in acl["Rules"]]
    assert len(set(metric_names)) == len(metric_names)
    allow = [rule for rule in acl["Rules"] if "Allow" in rule["Action"]]
    assert [rule["Name"] for rule in allow] == ["IpV4SetRuleRegionalWaf"]
    # Allow に一致した時点で後ろのルールは評価されないので、上限のルールは全部 Allow より前に置く
    assert max(rule["Priority"] for rule in rate_rules.values()) < allow[0]["Priority"]
    # 全体の合計は最後。先のルールが止めたリクエストを全体の合計に数えないため
    assert rate_rules[TOTAL]["Priority"] == max(rule["Priority"] for rule in rate_rules.values())
    assert "ScopeDownStatement" not in _rate(rate_rules[TOTAL])


def test_api_rules_tell_the_api_by_the_host_header(template, rate_rules):
    for name in ("PerUserRateLimitChat", "PerUserRateLimitApp",
                 "PerUserRateLimitTroubleshooting", "PerUserRateLimitMaterials"):
        api_param = EXPECTED[name][2]
        assert _rate(rate_rules[name])["ScopeDownStatement"] == _host(api_param), name
        # API の ID は英小文字と数字。Host は小文字にそろえてから比べる
        assert re.fullmatch(r"[a-z0-9]{10}", template["Parameters"][api_param]["Default"]), api_param


def test_question_and_rag_other_split_the_rag_api_without_gap_or_overlap(rate_rules):
    question = _rate(rate_rules["PerUserRateLimitQuestion"])["ScopeDownStatement"]
    other = _rate(rate_rules["PerUserRateLimitRagOther"])["ScopeDownStatement"]
    assert question == {"AndStatement": {"Statements": [_host("RagApiId"), *QUESTION_CONDITIONS]}}
    assert other == {"AndStatement": {"Statements": [
        _host("RagApiId"),
        {"NotStatement": {"Statement": {"AndStatement": {"Statements": QUESTION_CONDITIONS}}}},
    ]}}


@pytest.mark.parametrize("path,is_question", [
    ("/dev/rag/query", True),
    ("/dev/rag/query/", True),
    ("/dev/rag/query/stream", True),
    ("/dev/rag/query/stream/", True),
    ("/rag/query", True),
    ("/dev/rag/document", False),
    ("/dev/rag/knowhow/rewrite-proposal", False),
    ("/dev/rag/query/streams", False),
    ("/dev/rag/queryx", False),
])
def test_question_path_pattern(path, is_question):
    pattern = QUESTION_CONDITIONS[1]["RegexMatchStatement"]["RegexString"]
    assert bool(re.search(pattern, path)) is is_question


def test_question_paths_are_the_post_routes_of_the_rag_api_that_answer_questions():
    """RAG API に質問を受ける経路が増えたら、ここで気づく（増えた経路は「RAG API のほか」の 20 回に入ってしまう）。"""
    phase2 = _template("phase2-template.yaml")
    pattern = QUESTION_CONDITIONS[1]["RegexMatchStatement"]["RegexString"]
    posts = set()
    for resource in phase2["Resources"].values():
        for event in ((resource.get("Properties") or {}).get("Events") or {}).values():
            props = event.get("Properties") if isinstance(event, dict) else None
            if props and props.get("RestApiId") == "RagApi" and props.get("Method") == "POST":
                posts.add(props["Path"])
    assert {path for path in posts if re.search(pattern, path)} == {"/rag/query", "/rag/query/stream"}
    assert posts - {"/rag/query", "/rag/query/stream"} == {"/rag/knowhow/rewrite-proposal"}


def _dimensions(items):
    return {item["Name"]: item["Value"] for item in items}


def test_p2_alarm_sums_every_rate_rule(template, acl, rate_rules):
    alarm = template["Resources"]["PerUserRateLimitAlarm"]["Properties"]
    assert "-P2-" in alarm["AlarmName"]
    watched = {}
    expressions = []
    for item in alarm["Metrics"]:
        if "Expression" in item:
            expressions.append(item)
            continue
        metric = item["MetricStat"]["Metric"]
        assert (metric["Namespace"], metric["MetricName"]) == ("AWS/WAFV2", "BlockedRequests")
        assert (item["MetricStat"]["Period"], item["MetricStat"]["Stat"]) == (300, "Sum")
        assert item["ReturnData"] is False
        dims = _dimensions(metric["Dimensions"])
        assert dims["WebACL"] == acl["Name"], item["Id"]
        assert dims["Region"] == "AWS::Region"
        watched[item["Id"]] = dims["Rule"]
    assert sorted(watched.values()) == sorted(rule["VisibilityConfig"]["MetricName"] for rule in rate_rules.values())
    assert len(expressions) == 1 and expressions[0]["ReturnData"] is True
    # 止めた件数が無い 5 分は時系列に値が入らないので、0 で埋めてから足す
    terms = sorted(term.strip() for term in expressions[0]["Expression"].split("+"))
    assert terms == sorted(f"FILL({metric_id}, 0)" for metric_id in watched)
    assert (alarm["Threshold"], alarm["ComparisonOperator"]) == (1, "GreaterThanOrEqualToThreshold")


def test_p1_alarm_watches_only_the_blocks_by_the_ip_restriction(template, acl):
    alarm = template["Resources"]["WafBlockedRequestsAlarm"]["Properties"]
    assert (alarm["Namespace"], alarm["MetricName"]) == ("AWS/WAFV2", "BlockedRequests")
    dims = _dimensions(alarm["Dimensions"])
    # WebACL の区分は WebACL の名前。メトリクス名を指定すると、値の入らない時系列を見て鳴らない
    assert dims["WebACL"] == acl["Name"]
    assert acl["Name"] != acl["VisibilityConfig"]["MetricName"]
    # 既定の動作（Block）で止めた分は、Rule が WebACL のメトリクス名の時系列に出る。ALL は 429 の分も含む
    assert acl["DefaultAction"] == {"Block": {}}
    assert dims["Rule"] == acl["VisibilityConfig"]["MetricName"]
