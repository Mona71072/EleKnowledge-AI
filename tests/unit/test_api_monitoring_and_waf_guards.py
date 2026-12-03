"""新しい API を足した時に、監視（5XX のアラーム）と WAF の関連付けを書き忘れないことを、テンプレートで確かめる。

背景（2026-12-03）:
    API はテンプレートごとに増える（phase1 / phase2 / phase3 / announcements-monitoring、じっくり調べるの research）。
    5XX のアラームは監視テンプレート、WAF の関連付けは security-waf テンプレートか API と同じテンプレートにあり、
    API を足す PR で別のテンプレートを直し忘れても、どこも失敗しない。
    tests/unit/test_sam_api_no_extra_stage.py（余分な Stage ステージ）と同じく、infrastructure/ の全テンプレートから
    API を集めて、書き忘れを CI で止める。

決まり:
    - API（AWS::Serverless::Api / AWS::ApiGateway::RestApi）ごとに、監視テンプレートに
      AWS/ApiGateway の 5XXError を見る P1 のアラームがある。ApiName は監視テンプレートのパラメータ
      `<API の論理 ID>Name` を参照し、その既定値は API の名前（Environment=dev）と同じ
    - API ごとに WAF の関連付け（AWS::WAFv2::WebACLAssociation）があり、ResourceArn がその API の
      環境名のステージを指す（同じテンプレートなら `${<論理 ID>}`、security-waf なら `${<論理 ID>Id}`）
    - 意図して付けない API は、下の許可リストに理由を書いて外す
    - 応答を流して返す経路（ResponseTransferMode: RESPONSE_STREAM）があるなら、応答が始まった後の失敗
      （API Gateway では 200 に見える）を拾うアラームがある
"""
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
INFRA_DIR = ROOT / "infrastructure"
MONITORING = "infrastructure/sam/monitoring-template.yaml"
API_TYPES = ("AWS::Serverless::Api", "AWS::ApiGateway::RestApi")

# 5XX のアラームを意図して置かない API: {(テンプレートのファイル名, 論理 ID): 理由}
NO_5XX_ALARM_ALLOWED = {}
# WAF の関連付けを意図して置かない API: {(テンプレートのファイル名, 論理 ID): 理由}
NO_WAF_ALLOWED = {}


class _CfnLoader(yaml.SafeLoader):
    """!Ref・!Sub などの CloudFormation のタグを、中身のまま読む（!Ref X は {Ref: X}）。"""


def _construct_cfn_tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        value = loader.construct_scalar(node)
        if suffix == "Ref":
            return {"Ref": value}
        if suffix == "Sub":
            return {"Fn::Sub": value}
        return value
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_mapping(node, deep=True)


_CfnLoader.add_multi_constructor("!", _construct_cfn_tag)


def _templates():
    found = {}
    for path in sorted(list(INFRA_DIR.rglob("*.yaml")) + list(INFRA_DIR.rglob("*.yml"))):
        if ".aws-sam" in path.parts:
            continue
        doc = yaml.load(path.read_text(encoding="utf-8"), Loader=_CfnLoader)
        if isinstance(doc, dict) and isinstance(doc.get("Resources"), dict):
            found[path.relative_to(ROOT).as_posix()] = doc
    return found


TEMPLATES = _templates()


def _resources(doc, *types):
    return {name: res for name, res in doc["Resources"].items()
            if isinstance(res, dict) and res.get("Type") in types}


def _sub_text(value):
    """!Sub の文字列（短い形・リストの形）か、ただの文字列を返す。それ以外は None。"""
    if isinstance(value, str):
        return value
    if isinstance(value, dict) and "Fn::Sub" in value:
        sub = value["Fn::Sub"]
        return sub[0] if isinstance(sub, list) else sub
    return None


APIS = [(rel, name) for rel, doc in TEMPLATES.items() for name in _resources(doc, *API_TYPES)]
API_IDS = [f"{Path(rel).name}:{name}" for rel, name in APIS]


def _api_name_in_dev(rel, name):
    props = TEMPLATES[rel]["Resources"][name].get("Properties") or {}
    text = _sub_text(props.get("Name"))
    return None if text is None else text.replace("${Environment}", "dev")


def _monitoring_5xx_alarms():
    """監視テンプレートの、API Gateway の 5XXError を見るアラーム: {ApiName のパラメータ名: アラーム名}。"""
    doc = TEMPLATES[MONITORING]
    found = {}
    for alarm in _resources(doc, "AWS::CloudWatch::Alarm").values():
        props = alarm["Properties"]
        if (props.get("Namespace"), props.get("MetricName")) != ("AWS/ApiGateway", "5XXError"):
            continue
        for dim in props.get("Dimensions") or []:
            if dim.get("Name") == "ApiName" and isinstance(dim.get("Value"), dict) and "Ref" in dim["Value"]:
                found[dim["Value"]["Ref"]] = _sub_text(props["AlarmName"])
    return found


def _waf_targets(docs=None):
    """全テンプレートの WAF の関連付けが指す `${...}` の名前と、ステージの部分の組。"""
    targets = []
    for doc in (TEMPLATES.values() if docs is None else docs):
        for res in _resources(doc, "AWS::WAFv2::WebACLAssociation").values():
            arn = _sub_text((res.get("Properties") or {}).get("ResourceArn")) or ""
            marker = "::/restapis/${"
            if marker not in arn:
                continue
            rest = arn.split(marker, 1)[1]
            ref, _, tail = rest.partition("}")
            targets.append((ref, tail))
    return targets


def test_known_apis_are_collected():
    """集め方が壊れて「対象 0 件で通る」ことを防ぐ。"""
    collected = {(Path(rel).name, name) for rel, name in APIS}
    assert {
        ("phase1-template.yaml", "AuthApi"),
        ("phase2-template.yaml", "RagApi"),
        ("phase2-template.yaml", "ChatApi"),
        ("phase3-template.yaml", "TroubleshootingApi"),
        ("announcements-monitoring-template.yaml", "AppApi"),
    } <= collected


def test_allow_lists_name_real_apis_with_reasons():
    collected = {(Path(rel).name, name) for rel, name in APIS}
    for allowed in (NO_5XX_ALARM_ALLOWED, NO_WAF_ALLOWED):
        for key, reason in allowed.items():
            assert key in collected, f"{key} はもう無い API です。許可リストから外してください"
            assert isinstance(reason, str) and len(reason.strip()) >= 10, f"{key} に理由を書いてください"


@pytest.mark.parametrize("rel,name", APIS, ids=API_IDS)
def test_every_api_has_a_p1_5xx_alarm(rel, name):
    if (Path(rel).name, name) in NO_5XX_ALARM_ALLOWED:
        pytest.skip(NO_5XX_ALARM_ALLOWED[(Path(rel).name, name)])
    alarms = _monitoring_5xx_alarms()
    param = f"{name}Name"
    assert param in alarms, (
        f"{rel} の {name} に 5XX のアラームがありません。{MONITORING} にパラメータ {param}（既定値は API の名前）と、"
        "AWS/ApiGateway の 5XXError を見る P1 のアラームを足してください。意図して置かない時は、"
        "このテストの NO_5XX_ALARM_ALLOWED に理由を書いてください。"
    )
    assert "-P1-" in alarms[param], f"{name} の 5XX のアラームは P1 にしてください（利用者に失敗が返っている）"
    default = TEMPLATES[MONITORING]["Parameters"][param].get("Default")
    expected = _api_name_in_dev(rel, name)
    # 環境のほかの置き換え（${StackSuffix} など）が残る名前は、既定値を比べられないので比べない
    assert expected is None or "${" in expected or default == expected, (
        f"{MONITORING} の {param} の既定値 {default!r} が、API の名前（dev では {expected!r}）と違います。"
        "名前が違うと、アラームは値の入らない時系列を見て鳴りません。"
    )


@pytest.mark.parametrize("rel,name", APIS, ids=API_IDS)
def test_every_api_stage_is_associated_with_waf(rel, name):
    if (Path(rel).name, name) in NO_WAF_ALLOWED:
        pytest.skip(NO_WAF_ALLOWED[(Path(rel).name, name)])
    targets = _waf_targets()
    hits = [tail for ref, tail in targets if ref in (name, f"{name}Id")]
    assert hits, (
        f"{rel} の {name} に WAF の関連付けがありません。security-waf-template.yaml に {name}Id のパラメータと "
        "AWS::WAFv2::WebACLAssociation を足すか、同じテンプレートに関連付けを書いてください（IP 制限が効きません）。"
        "意図して置かない時は、このテストの NO_WAF_ALLOWED に理由を書いてください。"
    )
    # 環境名のステージを指す（余分な Stage ステージではなく）
    assert all(tail == "/stages/${Environment}" for tail in hits), hits


def test_streaming_routes_have_an_alarm_for_failures_after_the_response_started():
    """応答を流す経路は、始まった後の失敗が 200 に見えて 5XX のアラームに乗らない。"""
    streaming = []
    for rel, doc in TEMPLATES.items():
        for name, res in _resources(doc, "AWS::Serverless::Function").items():
            for event in ((res.get("Properties") or {}).get("Events") or {}).values():
                if isinstance(event, dict) and (event.get("Properties") or {}).get("ResponseTransferMode") == "RESPONSE_STREAM":
                    streaming.append(f"{Path(rel).name}:{name}")
    if not streaming:
        pytest.skip("応答を流す経路は無い")
    monitoring = TEMPLATES[MONITORING]["Resources"]
    for required in ("RagStreamAnswerLostAlarm", "RagStreamErrorsAlarm"):
        assert required in monitoring, (streaming, required)


def test_waf_target_parser_reads_both_forms():
    doc = yaml.load("""
Resources:
  A:
    Type: AWS::WAFv2::WebACLAssociation
    Properties:
      ResourceArn: !Sub arn:aws:apigateway:${AWS::Region}::/restapis/${RagApiId}/stages/${Environment}
  B:
    Type: AWS::WAFv2::WebACLAssociation
    Properties:
      ResourceArn: !Sub arn:aws:apigateway:${AWS::Region}::/restapis/${ResearchApi}/stages/${Environment}
""", Loader=_CfnLoader)
    assert sorted(_waf_targets([doc])) == [("RagApiId", "/stages/${Environment}"),
                                           ("ResearchApi", "/stages/${Environment}")]
