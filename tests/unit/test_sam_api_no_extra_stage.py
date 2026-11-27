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
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
INFRA_DIR = ROOT / "infrastructure"

# 余分なステージを作らない指定として認める値。'2.0' は定義の形式（Swagger 2.0）を変えない。
ALLOWED_PREFIXES = ("2.0", "3.0", "3.1")


class _CfnLoader(yaml.SafeLoader):
    """!Ref・!Sub などの CloudFormation のタグを、中身のまま読む。"""


def _construct_cfn_tag(loader, _suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return loader.construct_scalar(node)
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
    # 数値の 2.0 は SAM が受け付けないので、文字列だけを認める
    return isinstance(version, str) and version.startswith(ALLOWED_PREFIXES)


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


@pytest.mark.parametrize("rel", sorted(TEMPLATES))
def test_api_events_do_not_create_implicit_api_without_open_api_version(rel):
    """RestApiId の無い Api イベントは、SAM が暗黙の API を作る。その時も同じ指定が要る。"""
    doc = TEMPLATES[rel]
    if _is_allowed(_globals_api(doc).get("OpenApiVersion")):
        return
    implicit = []
    for name, res in _resources(doc, "AWS::Serverless::Function").items():
        events = ((res.get("Properties") or {}).get("Events")) or {}
        for event_name, event in events.items():
            if not isinstance(event, dict) or event.get("Type") != "Api":
                continue
            if not (event.get("Properties") or {}).get("RestApiId"):
                implicit.append(f"{name}.{event_name}")
    assert not implicit, (
        f"{rel}: RestApiId の無い Api イベントがあります（{', '.join(implicit)}）。"
        "RestApiId で既存の API を指すか、Globals.Api に OpenApiVersion: '2.0' を書いてください。"
    )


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
