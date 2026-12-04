"""SAM が WAF の付かない `Stage` ステージを余分に作らないことを、テンプレートで確かめる。

背景（2026-11-27）:
    `AWS::Serverless::Api` に `OpenApiVersion` が無いと、SAM は Deployment に
    `StageName: Stage` を付け、API Gateway に `Stage` という名前のステージができる。
    WAF の関連付けは環境名のステージ（dev など）にだけ付くので、`Stage` は IP 制限を通らない。
    `OpenApiVersion` を書けば、この余分なステージは作られない。

    根拠: AWS SAM の文書（AWS::Serverless::Api の OpenApiVersion）
    https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-resource-api.html

新しい API を足した時も、このテストが同じ指定を求める。
"""
import re
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
INFRA_DIR = ROOT / "infrastructure"

# 余分なステージを作らない指定として認める値。'2.0' は定義の形式（Swagger 2.0）を変えない。
# 3.0.x は SAM が受け付ける OpenAPI 3 の書き方（定義の形式が変わるので、選ぶ時は変換結果を確かめること）。
# SAM は各桁を 1 文字の数字として検証するので、'3.0.10' は変換に失敗する。
OPEN_API_3 = re.compile(r"3\.0\.\d")

# Api イベントを持てるリソース。どちらも RestApiId が無いと、SAM が暗黙の API を作る。
API_EVENT_HOLDERS = ("AWS::Serverless::Function", "AWS::Serverless::StateMachine")


class _CfnLoader(yaml.SafeLoader):
    """!Ref・!Sub などの CloudFormation のタグを、中身のまま読む。"""


def _construct_cfn_tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        value = loader.construct_scalar(node)
        # `!Ref X` は `{Ref: X}` として読む。ただの文字列 `X` と見分けるため
        return {"Ref": value} if suffix == "Ref" else value
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_mapping(node, deep=True)


_CfnLoader.add_multi_constructor("!", _construct_cfn_tag)


def _templates():
    """infrastructure/ 配下の SAM・CloudFormation テンプレート（ビルドの出力は除く）。"""
    found = {}
    for path in sorted(list(INFRA_DIR.rglob("*.yaml")) + list(INFRA_DIR.rglob("*.yml"))):
        if ".aws-sam" in path.parts:
            continue
        doc = yaml.load(path.read_text(encoding="utf-8"), Loader=_CfnLoader)
        if isinstance(doc, dict) and isinstance(doc.get("Resources"), dict):
            found[path.relative_to(ROOT).as_posix()] = doc
    return found


TEMPLATES = _templates()


def _resources(doc, resource_type):
    return {
        name: res
        for name, res in doc["Resources"].items()
        if isinstance(res, dict) and res.get("Type") == resource_type
    }


def _globals_api(doc):
    return ((doc.get("Globals") or {}).get("Api")) or {}


def _is_allowed(version):
    # 数値の 2.0 や '2.0x' のような値は SAM の変換が失敗するので、文字列の完全一致だけを認める
    return isinstance(version, str) and (version == "2.0" or OPEN_API_3.fullmatch(version) is not None)


def test_is_allowed_accepts_only_exact_versions():
    assert _is_allowed("2.0")
    assert _is_allowed("3.0.1")
    for bad in (None, 2.0, "", "2.0oops", "2", "3.0", "3.0.1x", "3.0.10", "Stage"):
        assert not _is_allowed(bad), bad


SERVERLESS_APIS = [
    (rel, name)
    for rel, doc in TEMPLATES.items()
    for name in _resources(doc, "AWS::Serverless::Api")
]


def test_known_apis_are_collected():
    """集め方が壊れて「対象 0 件で通る」ことを防ぐ。"""
    collected = {(Path(rel).name, name) for rel, name in SERVERLESS_APIS}
    expected = {
        ("phase1-template.yaml", "AuthApi"),
        ("phase2-template.yaml", "RagApi"),
        ("phase2-template.yaml", "ChatApi"),
        ("phase3-template.yaml", "TroubleshootingApi"),
        ("announcements-monitoring-template.yaml", "AppApi"),
    }
    assert expected <= collected


@pytest.mark.parametrize("rel,name", SERVERLESS_APIS, ids=[f"{Path(r).name}:{n}" for r, n in SERVERLESS_APIS])
def test_serverless_api_sets_open_api_version(rel, name):
    doc = TEMPLATES[rel]
    props = doc["Resources"][name].get("Properties") or {}
    version = props.get("OpenApiVersion", _globals_api(doc).get("OpenApiVersion"))
    assert _is_allowed(version), (
        f"{rel} の {name} に OpenApiVersion: '2.0' を書いてください。"
        "無いと SAM が WAF の付かない Stage ステージを余分に作ります。"
    )


# SAM が暗黙の API に使う論理 ID。同じ名前で API を書いても、暗黙の API として扱われる。
IMPLICIT_API_ID = "ServerlessRestApi"


def _ref_target(value):
    """`!Ref X`・`{Ref: X}` から、参照先の論理 ID を取り出す。ただの文字列は参照ではないので認めない。"""
    if isinstance(value, dict) and set(value) == {"Ref"} and isinstance(value["Ref"], str):
        return value["Ref"]
    return None


def _api_events_outside_explicit_api(doc):
    """明示した AWS::Serverless::Api を指していない Api イベントの一覧。"""
    explicit = set(_resources(doc, "AWS::Serverless::Api"))
    found = []
    for resource_type in API_EVENT_HOLDERS:
        for name, res in _resources(doc, resource_type).items():
            events = ((res.get("Properties") or {}).get("Events")) or {}
            for event_name, event in events.items():
                if not isinstance(event, dict) or event.get("Type") != "Api":
                    continue
                target = _ref_target((event.get("Properties") or {}).get("RestApiId"))
                if target not in explicit or target == IMPLICIT_API_ID:
                    found.append(f"{name}.{event_name}")
    return found


@pytest.mark.parametrize("rel", sorted(TEMPLATES))
def test_api_events_point_to_explicit_api(rel):
    """Api イベントは、同じテンプレートに明示した AWS::Serverless::Api を RestApiId で指すこと。

    RestApiId が無い、または暗黙の API（ServerlessRestApi）を指すと、SAM が別の API（ステージ Prod）を作る。
    その API には、明示した API のオーソライザーも WAF の関連付けも付かない。
    Globals.Api に OpenApiVersion があっても同じなので、例外は認めない。
    """
    outside = _api_events_outside_explicit_api(TEMPLATES[rel])
    assert not outside, (
        f"{rel}: 明示した API を指していない Api イベントがあります（{', '.join(outside)}）。"
        "RestApiId: !Ref <テンプレートに書いた AWS::Serverless::Api の名前> としてください。"
    )


def _doc_with_event(resource_type, rest_api_id, globals_api=None):
    event_props = {"Path": "/x", "Method": "get"}
    if rest_api_id is not None:
        event_props["RestApiId"] = rest_api_id
    doc = {
        "Resources": {
            "AppApi": {"Type": "AWS::Serverless::Api", "Properties": {"StageName": "dev", "OpenApiVersion": "2.0"}},
            "Worker": {"Type": resource_type, "Properties": {"Events": {"Get": {"Type": "Api", "Properties": event_props}}}},
        }
    }
    if globals_api is not None:
        doc["Globals"] = {"Api": globals_api}
    return doc


@pytest.mark.parametrize("resource_type", API_EVENT_HOLDERS)
def test_api_event_check_accepts_only_explicit_api(resource_type):
    assert _api_events_outside_explicit_api(_doc_with_event(resource_type, {"Ref": "AppApi"})) == []
    # !Ref を付け忘れた、ただの文字列（参照にならず、実際の API とつながらない）
    assert _api_events_outside_explicit_api(_doc_with_event(resource_type, "AppApi")) == ["Worker.Get"]
    # RestApiId が無い。Globals.Api に OpenApiVersion があっても、暗黙の API ができる
    assert _api_events_outside_explicit_api(_doc_with_event(resource_type, None)) == ["Worker.Get"]
    assert _api_events_outside_explicit_api(
        _doc_with_event(resource_type, None, globals_api={"OpenApiVersion": "2.0"})
    ) == ["Worker.Get"]
    # 暗黙の API や、テンプレートに無い名前を指している
    assert _api_events_outside_explicit_api(_doc_with_event(resource_type, {"Ref": "ServerlessRestApi"})) == ["Worker.Get"]
    # 暗黙の API と同じ名前で API を書いても、SAM は暗黙の API として扱う
    same_name = _doc_with_event(resource_type, {"Ref": IMPLICIT_API_ID})
    same_name["Resources"][IMPLICIT_API_ID] = same_name["Resources"].pop("AppApi")
    assert _api_events_outside_explicit_api(same_name) == ["Worker.Get"]
    assert _api_events_outside_explicit_api(_doc_with_event(resource_type, {"Fn::ImportValue": "x"})) == ["Worker.Get"]


def test_yaml_ref_and_plain_string_are_told_apart():
    """実際の YAML で、`!Ref AppApi` は通り、`AppApi`（ただの文字列）は通らないこと。"""
    template = """
Resources:
  AppApi:
    Type: AWS::Serverless::Api
    Properties:
      StageName: !Ref Environment
      OpenApiVersion: '2.0'
  Worker:
    Type: AWS::Serverless::Function
    Properties:
      Events:
        Get:
          Type: Api
          Properties:
            RestApiId: {rest_api_id}
            Path: /x
            Method: get
"""
    with_ref = yaml.load(template.replace("{rest_api_id}", "!Ref AppApi"), Loader=_CfnLoader)
    plain = yaml.load(template.replace("{rest_api_id}", "AppApi"), Loader=_CfnLoader)
    assert _api_events_outside_explicit_api(with_ref) == []
    assert _api_events_outside_explicit_api(plain) == ["Worker.Get"]


@pytest.mark.parametrize("rel", sorted(TEMPLATES))
def test_raw_deployment_does_not_create_unmanaged_stage(rel):
    """生の AWS::ApiGateway::Deployment の StageName も、スタックに見えないステージを作る。"""
    doc = TEMPLATES[rel]
    offenders = [
        name
        for name, res in _resources(doc, "AWS::ApiGateway::Deployment").items()
        if "StageName" in (res.get("Properties") or {})
    ]
    assert not offenders, (
        f"{rel}: {', '.join(offenders)} の StageName を外し、"
        "ステージは AWS::ApiGateway::Stage で作ってください（WAF を関連付けられるようにするため）。"
    )
