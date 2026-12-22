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
      環境名のステージを指す。`${X}` は置き換えの対応表と参照先まで解決し、同じテンプレートの API リソースか、
      security-waf の形のパラメータ `<論理 ID>Id` を指していること
    - 意図して付けない API は、下の許可リストに理由を書いて外す
    - 応答を流して返す関数（ResponseTransferMode: RESPONSE_STREAM）ごとに、その関数の失敗を拾う P1 のアラームがある
      （応答が始まった後の失敗は API Gateway では 200 に見え、5XX のアラームに乗らない）
    - バケット（AWS::S3::Bucket）に PublicAccessBlockConfiguration を書かない。組織の SCP が
      s3:PutBucketPublicAccessBlock を拒否し、バケットの作成が配備の時に失敗する（テンプレートの検証では分からない。
      2026-12-19 に WAF のログ用バケットで失敗）。新しいバケットは既定で 4 項目とも有効。
      既にあって指定を持つバケットだけ、下の許可リストに置く（値は 4 項目とも有効のまま）
"""
import copy
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
INFRA_DIR = ROOT / "infrastructure"
MONITORING = "infrastructure/sam/monitoring-template.yaml"
API_TYPES = ("AWS::Serverless::Api", "AWS::ApiGateway::RestApi")

# 5XX のアラームを意図して置かない API: {(テンプレートのファイル名, 論理 ID): 理由}
NO_5XX_ALARM_ALLOWED = {
    # じっくり調べるの API は、5XX の P1 のアラームを調査のスタック自身に持つ（監視テンプレートではなく）。
    # API の名前が StackSuffix で変わり（itai のスタックと dev）、共有 dev には調査のスタックがまだ無い。
    # 監視テンプレートに置くと、値の入らない時系列を見るアラームが共有 dev にできる
    ("research-template.yaml", "ResearchApi"): (
        "5XX の P1 のアラームは調査のスタック自身にある（research-template.yaml の ResearchApi5xxAlarm。"
        "形は tests/unit/test_rag_research_sam.py が確かめる）"
    ),
}
# WAF の関連付けを意図して置かない API: {(テンプレートのファイル名, 論理 ID): 理由}
NO_WAF_ALLOWED = {}


class _CfnLoader(yaml.SafeLoader):
    """!Ref・!Sub などの CloudFormation のタグを、中身のまま読む（!Ref X は {Ref: X}、!Sub は {Fn::Sub: ...}）。"""


def _construct_cfn_tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        value = loader.construct_scalar(node)
        if suffix == "Ref":
            return {"Ref": value}
        if suffix == "Sub":
            return {"Fn::Sub": value}
        return value
    if isinstance(node, yaml.SequenceNode):
        value = loader.construct_sequence(node, deep=True)
        # !Sub [文字列, {置き換えの対応表}] も Fn::Sub の形にそろえる
        return {"Fn::Sub": value} if suffix == "Sub" else value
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


def _sub_parts(value):
    """Fn::Sub の (文字列, 置き換えの対応表) を返す。ただの文字列は対応表なし。Fn::Sub でなければ (None, {})。"""
    if isinstance(value, str):
        return value, {}
    if isinstance(value, dict) and "Fn::Sub" in value:
        sub = value["Fn::Sub"]
        if isinstance(sub, list):
            return sub[0], (sub[1] if len(sub) > 1 and isinstance(sub[1], dict) else {})
        return sub, {}
    return None, {}


def _sub_text(value):
    return _sub_parts(value)[0]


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


def _waf_targets(templates=None):
    """WAF の関連付けが指す API と、ステージの部分の一覧。

    `${X}` を、置き換えの対応表と参照先まで解決する:
    - 同じテンプレートの API リソース X → ("api", テンプレートの識別, X)
    - 同じテンプレートのパラメータ `<論理 ID>Id`（security-waf の形） → ("param", None, <論理 ID>)
    - それ以外（別の値への置き換え・決まった文字列など） → ("unknown", None, 中身)
    """
    targets = []
    for rel, doc in (TEMPLATES if templates is None else templates).items():
        apis = set(_resources(doc, *API_TYPES))
        params = set(doc.get("Parameters") or {})
        for res in _resources(doc, "AWS::WAFv2::WebACLAssociation").values():
            text, mapping = _sub_parts((res.get("Properties") or {}).get("ResourceArn"))
            marker = "::/restapis/${"
            if not text or marker not in text:
                continue
            var, _, tail = text.split(marker, 1)[1].partition("}")
            if var in mapping:
                value = mapping[var]
                if not (isinstance(value, dict) and set(value) == {"Ref"}):
                    targets.append((("unknown", None, repr(value)), tail))
                    continue
                var = value["Ref"]
            if var in apis:
                targets.append((("api", rel, var), tail))
            elif var in params and var.endswith("Id"):
                targets.append((("param", None, var[:-2]), tail))
            else:
                targets.append((("unknown", None, var), tail))
    return targets


def _waf_hits(rel, name, targets):
    return [tail for target, tail in targets if target in (("api", rel, name), ("param", None, name))]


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


# 公開ブロックの指定を残してよいバケット: {(テンプレートの場所, 論理 ID): 理由}
# 既にあるバケットは、指定を変えなければ PutBucketPublicAccessBlock が呼ばれない。新しいバケットは足さない
PUBLIC_ACCESS_BLOCK_ALLOWED = {
    ("infrastructure/sam/legal-rag-data-template.yaml", "LawDataBucket"):
        "既にあるバケット。指定を変えなければ PutBucketPublicAccessBlock は呼ばれない",
    ("infrastructure/sam/legal-rag-data-import-template.yaml", "LawDataBucket"):
        "既にあるバケットをスタックに取り込むためのテンプレート。取り込み元の設定と同じに書く",
}
PUBLIC_ACCESS_BLOCK_ALL_ON = {"BlockPublicAcls": True, "IgnorePublicAcls": True,
                              "BlockPublicPolicy": True, "RestrictPublicBuckets": True}
BUCKETS = [(rel, name) for rel, doc in TEMPLATES.items() for name in _resources(doc, "AWS::S3::Bucket")]


@pytest.mark.parametrize("rel,name", BUCKETS, ids=[f"{Path(rel).name}:{name}" for rel, name in BUCKETS])
def test_new_buckets_do_not_set_public_access_block(rel, name):
    props = TEMPLATES[rel]["Resources"][name].get("Properties") or {}
    if (rel, name) in PUBLIC_ACCESS_BLOCK_ALLOWED:
        # 残してよいのは、今の値（4 項目とも有効）のままの時だけ。値を変えると SCP に拒否される
        assert props.get("PublicAccessBlockConfiguration") == PUBLIC_ACCESS_BLOCK_ALL_ON, (
            f"{rel} の {name} の PublicAccessBlockConfiguration が変わっています。"
            "既にあるバケットの指定は変えないでください（SCP が s3:PutBucketPublicAccessBlock を拒否します）。"
        )
        return
    assert "PublicAccessBlockConfiguration" not in props, (
        f"{rel} の {name} に PublicAccessBlockConfiguration があります。組織の SCP が "
        "s3:PutBucketPublicAccessBlock を拒否するので、配備の時にバケットの作成が失敗します。指定を外してください"
        "（新しいバケットは既定で 4 項目とも有効。docs/aws-migration-runbook.md）。"
    )


def test_public_access_block_allow_list_names_real_buckets_with_reasons():
    collected = set(BUCKETS)
    assert ("infrastructure/sam/security-waf-template.yaml", "WafLogBucket") in collected
    for key, reason in PUBLIC_ACCESS_BLOCK_ALLOWED.items():
        assert key in collected, f"{key} はもう無いバケットです。許可リストから外してください"
        assert isinstance(reason, str) and len(reason.strip()) >= 10, f"{key} に理由を書いてください"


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
    hits = _waf_hits(rel, name, _waf_targets())
    assert hits, (
        f"{rel} の {name} に WAF の関連付けがありません。security-waf-template.yaml に {name}Id のパラメータと "
        "AWS::WAFv2::WebACLAssociation を足すか、同じテンプレートに関連付けを書いてください（IP 制限が効きません）。"
        "意図して置かない時は、このテストの NO_WAF_ALLOWED に理由を書いてください。"
    )
    # 環境名のステージを指す（余分な Stage ステージではなく）
    assert all(tail == "/stages/${Environment}" for tail in hits), hits


def test_every_waf_association_points_to_a_known_api():
    """置き換えで別の値を指していたり、決まった文字列だったりする関連付けが無い。"""
    unknown = [target for target, _ in _waf_targets() if target[0] == "unknown"]
    assert unknown == []


WAF_SAMPLE = """
Parameters:
  RagApiId: {Type: String}
  ChatApiId: {Type: String}
Resources:
  ResearchApi:
    Type: AWS::Serverless::Api
  OtherApi:
    Type: AWS::Serverless::Api
  A:
    Type: AWS::WAFv2::WebACLAssociation
    Properties:
      ResourceArn: RAG_ARN
  B:
    Type: AWS::WAFv2::WebACLAssociation
    Properties:
      ResourceArn: RESEARCH_ARN
"""
RAG_ARN = "!Sub arn:aws:apigateway:${AWS::Region}::/restapis/${RagApiId}/stages/${Environment}"
RESEARCH_ARN = "!Sub arn:aws:apigateway:${AWS::Region}::/restapis/${ResearchApi}/stages/${Environment}"


def _waf_sample(rag_arn=RAG_ARN, research_arn=RESEARCH_ARN):
    text = WAF_SAMPLE.replace("RAG_ARN", rag_arn).replace("RESEARCH_ARN", research_arn)
    return _waf_targets({"t": yaml.load(text, Loader=_CfnLoader)})


def test_waf_target_parser_reads_both_forms():
    targets = _waf_sample()
    assert _waf_hits("t", "RagApi", targets) == ["/stages/${Environment}"]
    assert _waf_hits("t", "ResearchApi", targets) == ["/stages/${Environment}"]
    assert _waf_hits("t", "OtherApi", targets) == []


SUB_LIST = "arn:aws:apigateway:${AWS::Region}::/restapis/${RagApiId}/stages/${Environment}"


@pytest.mark.parametrize("rag_arn", [
    # 置き換えの対応表で、変数の名前は RagApiId のまま別の API の ID を指している（短い形・長い形）
    f"!Sub ['{SUB_LIST}', {{RagApiId: !Ref ChatApiId}}]",
    f"{{'Fn::Sub': ['{SUB_LIST}', {{RagApiId: !Ref ChatApiId}}]}}",
    # 対応表で、決まった文字列に置き換えている
    f"!Sub ['{SUB_LIST}', {{RagApiId: abc123}}]",
])
def test_waf_guard_resolves_the_substitution_map(rag_arn):
    targets = _waf_sample(rag_arn=rag_arn)
    assert _waf_hits("t", "RagApi", targets) == []
    # 別の API（ChatApi）を指す関連付けとして解決されるか、解決できない値として残る
    assert _waf_hits("t", "ChatApi", targets) or any(t[0] == "unknown" for t, _ in targets)


def test_waf_guard_resolves_a_map_to_another_api_in_the_same_template():
    research = ("!Sub ['arn:aws:apigateway:${AWS::Region}::/restapis/${ResearchApi}/stages/${Environment}', "
                "{ResearchApi: !Ref OtherApi}]")
    targets = _waf_sample(research_arn=research)
    assert _waf_hits("t", "ResearchApi", targets) == []
    assert _waf_hits("t", "OtherApi", targets) == ["/stages/${Environment}"]


def _streaming_functions(templates):
    """応答を流す経路（ResponseTransferMode: RESPONSE_STREAM）を持つ関数の (テンプレート, 論理 ID)。"""
    found = []
    for rel, doc in templates.items():
        for name, res in _resources(doc, "AWS::Serverless::Function").items():
            for event in ((res.get("Properties") or {}).get("Events") or {}).values():
                props = event.get("Properties") if isinstance(event, dict) else None
                if (props or {}).get("ResponseTransferMode") == "RESPONSE_STREAM":
                    found.append((rel, name))
                    break
    return found


def _stream_failure_guards(monitoring, function):
    """監視テンプレートに、その関数の失敗を拾う守りがあるかを調べ、足りないものの一覧を返す。

    関数の名前は監視テンプレートのパラメータ `<論理 ID>Name` で受け取る（RagStreamFunction → RagStreamFunctionName）。
    - Lambda の Errors を、その関数名で見る P1 のアラーム（制限時間で切れた・起動に失敗した）
    - その関数のロググループから 500 以上の行を数えるメトリクスのフィルターと、それを見る P1 のアラーム
      （応答が始まった後の失敗。API Gateway では 200 に見える）
    """
    param = f"{function}Name"
    if param not in (monitoring.get("Parameters") or {}):
        return [f"パラメータ {param}"]
    alarms = [a["Properties"] for a in _resources(monitoring, "AWS::CloudWatch::Alarm").values()]
    p1 = [a for a in alarms if "-P1-" in (_sub_text(a.get("AlarmName")) or "")]
    missing = []
    errors = [a for a in p1
              if (a.get("Namespace"), a.get("MetricName")) == ("AWS/Lambda", "Errors")
              and {"Name": "FunctionName", "Value": {"Ref": param}} in (a.get("Dimensions") or [])]
    if not errors:
        missing.append(f"{param} の Lambda Errors を見る P1 のアラーム")
    metrics = set()
    for flt in _resources(monitoring, "AWS::Logs::MetricFilter").values():
        props = flt["Properties"]
        if _sub_text(props.get("LogGroupName")) != f"/aws/lambda/${{{param}}}":
            continue
        if "statusCode >= 500" not in (props.get("FilterPattern") or ""):
            continue
        for item in props.get("MetricTransformations") or []:
            metrics.add((_sub_text(item.get("MetricNamespace")), item.get("MetricName")))
    lost = [a for a in p1 if (_sub_text(a.get("Namespace")), a.get("MetricName")) in metrics]
    if not lost:
        missing.append(f"/aws/lambda/${{{param}}} の 500 以上の行を数えるフィルターと、それを見る P1 のアラーム")
    return missing


def test_streaming_functions_have_alarms_for_their_own_failures():
    """応答を流す関数ごとに、その関数の失敗を拾うアラームがある。"""
    streaming = _streaming_functions(TEMPLATES)
    assert ("infrastructure/sam/phase2-template.yaml", "RagStreamFunction") in streaming
    monitoring = TEMPLATES[MONITORING]
    for rel, function in streaming:
        missing = _stream_failure_guards(monitoring, function)
        assert not missing, f"{rel} の {function}: {MONITORING} に足りないもの: {missing}"


def test_stream_guard_fails_for_a_new_streaming_function():
    """応答を流す関数を新しく足し、監視を足していない入力では落ちる。"""
    phase2 = copy.deepcopy(TEMPLATES["infrastructure/sam/phase2-template.yaml"])
    phase2["Resources"]["LawStreamFunction"] = copy.deepcopy(phase2["Resources"]["RagStreamFunction"])
    assert ("phase2", "LawStreamFunction") in _streaming_functions({"phase2": phase2})
    assert _stream_failure_guards(TEMPLATES[MONITORING], "LawStreamFunction")
    # 名前のパラメータだけ足しても、その関数を見るアラームが無ければ落ちる
    monitoring = copy.deepcopy(TEMPLATES[MONITORING])
    monitoring["Parameters"]["LawStreamFunctionName"] = {"Type": "String", "Default": ""}
    assert len(_stream_failure_guards(monitoring, "LawStreamFunction")) == 2
    # 既存の関数は通る
    assert _stream_failure_guards(TEMPLATES[MONITORING], "RagStreamFunction") == []
