"""WAF の利用者ごとの回数の上限（security-waf-template.yaml）の形を確かめる。

背景（2026-12-19）:
    上限を「全 API の合計で 5 分 300 回」の 1 本から、API ごとの 6 本と全体の合計 1 本に分けた。
    あわせて、アラーム 2 本が値の入らない時系列を見ていたのを直した（WebACL の区分にメトリクス名を
    指定していた。CloudWatch に出ている区分は WebACL の名前）。

決まり:
    - 上限のルールは、利用者（Authorization ヘッダー）ごとに数え、超えたら 429 を独自の本文で返す
    - 429 の応答の Access-Control-Allow-Origin は 1 つだけにする。API Gateway のゲートウェイ応答（DEFAULT_4XX）が
      付ける API のルールでは、WAF の側では付けない（2 つ付くと、ブラウザーが応答を画面に渡さない。
      2026-12-20 に共有 dev で確認）
    - 最初のルールは、許可リストに無い接続元を止める（上限のルールより前。429 ではなく 403 にして P1 に数える）
    - 上限のルールは IP 許可（Allow）より前、全体の合計は上限のルールの最後
    - API ごとのルールは、Host ヘッダーの先頭を、その API の ID のパラメータで見分ける
    - 「質問の送信」と「RAG API のほか」は、同じ条件の表と裏（どちらにも入らない・両方に入るリクエストが無い）
    - P2 のアラームは、上限のルールを全部足して見る（ルールを足してアラームに足し忘れると落ちる）
    - P2 のアラームは、直近 2 区間のどちらかで鳴る（値が遅れて届いても見逃さない）
    - P1 のアラームは、許可リストに無い接続元を止めた分だけを見る（429 の分を含む Rule=ALL を使わない）
    - アラームの WebACL の区分は WebACL の名前、Rule の区分は実際にあるメトリクス名
    - トークン（authorization）・cookie・クエリ文字列は、WebACL のデータ保護で伏せる
      （ログの設定の RedactedFields は、サンプルのリクエストには効かない）
"""
import json
import re
from pathlib import Path

import pytest

from test_iam_function_permissions import _template

ROOT = Path(__file__).resolve().parents[2]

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
CORS_HEADER = {"Name": "Access-Control-Allow-Origin", "Value": "*"}
# 上限のルールが見分ける API の、ゲートウェイ応答の置き場所: {API の ID のパラメータ: (テンプレート, API の資源の名前)}
API_TEMPLATES = {
    "RagApiId": ("phase2-template.yaml", "RagApi"),
    "ChatApiId": ("phase2-template.yaml", "ChatApi"),
    "AppApiId": ("announcements-monitoring-template.yaml", "AppApi"),
    "TroubleshootingApiId": ("phase3-template.yaml", "TroubleshootingApi"),
}
# テンプレートがこのブランチに無い API は、実物の設定を書く。
# 資料の登録（お試し）の API は、2026-12-20 に共有 dev の get-gateway-responses で DEFAULT_4XX のヘッダーを確認した
APIS_WITHOUT_TEMPLATE = {"MaterialsApiId": True}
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
        response = rule["Action"]["Block"]["CustomResponse"]
        assert set(rule["Action"]) == {"Block"}, name
        assert response["ResponseCode"] == 429, name
        assert response["CustomResponseBodyKey"] == "TooManyRequests", name
        assert set(response) <= {"ResponseCode", "CustomResponseBodyKey", "ResponseHeaders"}, name
        assert rule["VisibilityConfig"]["MetricName"] == f"EleKnowledge{name}", name


def _gateway_adds_cors_to_4xx(api_param):
    """その API の 4XX のゲートウェイ応答（WAF が止めた時の応答を含む）に、API Gateway がヘッダーを付けるか。"""
    if api_param in APIS_WITHOUT_TEMPLATE:
        return APIS_WITHOUT_TEMPLATE[api_param]
    file_name, resource = API_TEMPLATES[api_param]
    responses = _template(file_name)["Resources"][resource]["Properties"].get("GatewayResponses", {})
    headers = responses.get("DEFAULT_4XX", {}).get("ResponseParameters", {}).get("Headers", {})
    return headers.get("Access-Control-Allow-Origin") == "'*'"


def test_the_429_carries_exactly_one_cors_header(rate_rules):
    """ヘッダーが 0 個でも 2 個でも、ブラウザーは 429 の応答を画面に渡さない（画面は「通信できなかった」を出す）。"""
    for name, (_, _, api_param) in EXPECTED.items():
        headers = rate_rules[name]["Action"]["Block"]["CustomResponse"].get("ResponseHeaders", [])
        if api_param is None:
            continue
        if _gateway_adds_cors_to_4xx(api_param):
            # API Gateway が付けるので、WAF の側では付けない
            assert headers == [], name
        else:
            assert headers == [CORS_HEADER], name
    # 全体の合計は、付いている API の大半（10 個のうち 9 個）に DEFAULT_4XX があるので付けない。
    # 認証の API（全体の合計だけが掛かる）にも DEFAULT_4XX がある
    assert "ResponseHeaders" not in rate_rules[TOTAL]["Action"]["Block"]["CustomResponse"]
    auth = _template("phase1-template.yaml")["Resources"]["AuthApi"]["Properties"]["GatewayResponses"]
    assert auth["DEFAULT_4XX"]["ResponseParameters"]["Headers"]["Access-Control-Allow-Origin"] == "'*'"
    # 今の形: ヘッダーを WAF の側で付けるのは、トラブルシューティングのルールだけ
    with_header = {name for name, rule in rate_rules.items()
                   if rule["Action"]["Block"]["CustomResponse"].get("ResponseHeaders")}
    assert with_header == {"PerUserRateLimitTroubleshooting"}


def test_the_429_body_names_the_error_the_screen_looks_for(acl):
    body = acl["CustomResponseBodies"]["TooManyRequests"]
    assert body["ContentType"] == "APPLICATION_JSON"
    content = json.loads(body["Content"])
    # 画面は error の名前でこの本文の文を出す（frontend/src/lib/chat-send-error.mjs）
    assert content["error"] == "TooManyRequests"
    # 文は決めたものをそのまま置く。数える時間の幅（PerUserRateWindowSec）を変えても文がずれないよう、
    # 待つ時間の長さは書かない
    assert content["message"] == "短時間にリクエストが集中したため一時的に制限しています。少し時間をおいて再度お試しください。"
    # この文が画面にそのまま出ることは、画面のテストが同じ文で確かめている（文を変える時は両方を直す）
    screen_test = (ROOT / "frontend" / "tests" / "chat-send-error.test.mjs").read_text(encoding="utf-8")
    assert f"[429, 'TooManyRequests', '{content['message']}']" in screen_test


def test_rate_rules_run_before_the_ip_allow_rule_and_the_total_runs_last(acl, rate_rules):
    priorities = [rule["Priority"] for rule in acl["Rules"]]
    assert len(set(priorities)) == len(priorities)
    metric_names = [rule["VisibilityConfig"]["MetricName"] for rule in acl["Rules"]]
    assert len(set(metric_names)) == len(metric_names)
    allow = [rule for rule in acl["Rules"] if "Allow" in rule["Action"]]
    assert [rule["Name"] for rule in allow] == ["IpV4SetRuleRegionalWaf"]
    # Allow に一致した時点で後ろのルールは評価されないので、上限のルールは全部 Allow より前に置く
    assert max(rule["Priority"] for rule in rate_rules.values()) < allow[0]["Priority"]
    # 上限のルールは、許可リストに無い接続元を止めるルールより後
    assert min(rule["Priority"] for rule in rate_rules.values()) > _ip_block(acl)["Priority"]
    # 全体の合計は最後。先のルールが止めたリクエストを全体の合計に数えないため
    assert rate_rules[TOTAL]["Priority"] == max(rule["Priority"] for rule in rate_rules.values())
    assert "ScopeDownStatement" not in _rate(rate_rules[TOTAL])


def _ip_block(acl):
    return next(rule for rule in acl["Rules"] if rule["Name"] == "BlockOutsideAllowedIPs")


def test_the_first_rule_blocks_addresses_outside_the_allow_list(acl):
    block = _ip_block(acl)
    assert block["Priority"] == min(rule["Priority"] for rule in acl["Rules"])
    # 独自の応答を付けない Block（403）。429 にしない
    assert block["Action"] == {"Block": {}}
    allow = next(rule for rule in acl["Rules"] if "Allow" in rule["Action"])
    # 許可のルールと同じ IP の一覧の、裏を止める
    assert block["Statement"] == {"NotStatement": {"Statement": allow["Statement"]}}
    assert allow["Statement"] == {"IPSetReferenceStatement": {"Arn": "AllowedIPSet.Arn"}}
    # このルールが外れた時の備えとして、既定の動作は Block のまま
    assert acl["DefaultAction"] == {"Block": {}}


def test_tokens_are_masked_in_everything_waf_emits(template, acl):
    protections = acl["DataProtectionConfig"]["DataProtections"]
    assert {"Field": {"FieldType": "SINGLE_HEADER", "FieldKeys": ["authorization"]},
            "Action": "SUBSTITUTION"} in protections
    assert {"Field": {"FieldType": "SINGLE_HEADER", "FieldKeys": ["cookie"]}, "Action": "SUBSTITUTION"} in protections
    assert {"Field": {"FieldType": "QUERY_STRING"}, "Action": "SUBSTITUTION"} in protections
    for item in protections:
        # 伏せる対象から、429 のログに付く「数えたキーの値」（トークン）と、一致の詳細を外さない
        assert not item.get("ExcludeRateBasedDetails") and not item.get("ExcludeRuleMatchDetails"), item
        # HASH は値の先頭 64 バイトだけを使う。JWT では利用者を見分けられないので使わない
        assert item["Action"] == "SUBSTITUTION", item
    # ログの設定の側の伏せ方も残す
    redacted = template["Resources"]["WafLoggingConfiguration"]["Properties"]["RedactedFields"]
    assert {"SingleHeader": {"Name": "authorization"}} in redacted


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
    # FILL は、値が届く前の最新の区間を 0 にする。最新の 1 区間だけを見ると、遅れて届いた分を見逃す
    assert (alarm["EvaluationPeriods"], alarm["DatapointsToAlarm"]) == (2, 1)


def test_p1_alarm_watches_only_the_blocks_by_the_ip_restriction(template, acl):
    alarm = template["Resources"]["WafBlockedRequestsAlarm"]["Properties"]
    assert (alarm["Namespace"], alarm["MetricName"]) == ("AWS/WAFV2", "BlockedRequests")
    dims = _dimensions(alarm["Dimensions"])
    # WebACL の区分は WebACL の名前。メトリクス名を指定すると、値の入らない時系列を見て鳴らない
    assert dims["WebACL"] == acl["Name"]
    assert acl["Name"] != acl["VisibilityConfig"]["MetricName"]
    # 許可リストに無い接続元を止めるルールだけを見る。ALL は 429 の分も含む
    assert dims["Rule"] == _ip_block(acl)["VisibilityConfig"]["MetricName"]
