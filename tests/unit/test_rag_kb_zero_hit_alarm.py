"""KB 0 件アラーム（monitoring-template の MetricFilter / Alarm）と、その元になる rag_request の mode 項目。"""
import importlib.util
import json
import os
import re
import sys
import time
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
RAG_DIR = ROOT / "lambda" / "rag" / "rag-function"

os.environ.setdefault("CHATLOGS_TABLE", "chatlogs-test")
os.environ.setdefault("KB_SOURCE_BUCKET", "kb-source-bucket")
os.environ.setdefault("KB_SOURCE_PREFIX", "docs/")
os.environ.setdefault("DOCUMENTS_BUCKET", "documents-test")


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, RAG_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


telemetry = _load("rag_zero_hit_telemetry", "telemetry.py")


class _CfnLoader(yaml.SafeLoader):
    """CloudFormation の短縮タグ（!Ref / !Sub / !If …）を長い形の辞書へ読み替える。"""


def _construct_cfn_tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        value = loader.construct_scalar(node)
    elif isinstance(node, yaml.SequenceNode):
        value = loader.construct_sequence(node, deep=True)
    else:
        value = loader.construct_mapping(node, deep=True)
    if suffix in ("Ref", "Condition"):
        return {suffix: value}
    return {f"Fn::{suffix}": value}


_CfnLoader.add_multi_constructor("!", _construct_cfn_tag)


def _monitoring():
    text = (ROOT / "infrastructure" / "sam" / "monitoring-template.yaml").read_text()
    return yaml.load(text, Loader=_CfnLoader)


# ------------------------------------------------------------------ rag_request の mode
def test_request_mode_only_distinguishes_law():
    assert telemetry.request_mode_of({"body": json.dumps({"mode": "law"})}) == "law"
    assert telemetry.request_mode_of({"body": json.dumps({"mode": "normal"})}) == "normal"
    assert telemetry.request_mode_of({"body": json.dumps({"mode": "spec"})}) == "normal"
    assert telemetry.request_mode_of({"body": json.dumps({"mode": "anything-user-typed"})}) == "normal"
    assert telemetry.request_mode_of({"body": json.dumps({"query": "x"})}) == "normal"
    assert telemetry.request_mode_of({"body": "not json"}) == "normal"
    assert telemetry.request_mode_of({}) == "normal"


def test_rag_request_line_carries_mode_without_question_text(capsys):
    question = "秘密の質問文です"
    event = {"httpMethod": "POST", "body": json.dumps({"query": question, "mode": "law"}),
             "requestContext": {"requestId": "req-z1"}}
    body = {"responseType": "not_found", "pageCandidates": [], "sourceDocuments": []}
    telemetry.log_request(event, {"statusCode": 200, "body": json.dumps(body)}, time.perf_counter())
    out = capsys.readouterr().out
    line = json.loads(out.strip().splitlines()[-1])
    assert line["event"] == "rag_request"
    assert line["responseType"] == "not_found" and line["mode"] == "law"
    assert question not in out


# ------------------------------------------------------------------ 監視スタックのテンプレート
def test_zero_hit_metric_filter_counts_all_modes_not_found_on_rag_log_group():
    res = _monitoring()["Resources"]["KbZeroHitFilter"]
    assert res["Type"] == "AWS::Logs::MetricFilter"
    props = res["Properties"]
    assert props["LogGroupName"] == {
        "Fn::If": [
            "HasRagFunctionName",
            {"Fn::Sub": "/aws/lambda/${RagFunctionName}"},
            {"Fn::Sub": "/aws/lambda/rag-${Environment}"},
        ]
    }
    # 全モードを数える（mode で絞らない）
    assert props["FilterPattern"] == '{ $.event = "rag_request" && $.responseType = "not_found" }'
    metric = props["MetricTransformations"][0]
    assert metric["MetricName"] == "KbNotFoundRequests"
    assert metric["MetricNamespace"] == {"Fn::Sub": "${ProjectName}/Rag"}
    assert metric["MetricValue"] == "1"


def _assert_zero_hit_alarm_common(props):
    assert props["MetricName"] == "KbNotFoundRequests"
    assert props["Namespace"] == {"Fn::Sub": "${ProjectName}/Rag"}
    assert props["Statistic"] == "Sum"
    assert props["Period"] == 86400
    assert props["EvaluationPeriods"] == 1
    assert props["ComparisonOperator"] == "GreaterThanOrEqualToThreshold"
    assert props["TreatMissingData"] == "notBreaching"
    assert props["AlarmActions"] == [{"Ref": "AlertTopic"}]
    # 復旧（OK）の通知は P1 だけ。P2 の警告は ALARM だけを通知する（2026-12-03）
    if "-P1-" in props["AlarmName"]["Fn::Sub"]:
        assert props["OKActions"] == [{"Ref": "AlertTopic"}]
    else:
        assert "OKActions" not in props


def test_zero_hit_warning_alarm_is_p2_with_warning_threshold():
    alarm = _monitoring()["Resources"]["KbZeroHitWarningAlarm"]
    assert alarm["Type"] == "AWS::CloudWatch::Alarm"
    props = alarm["Properties"]
    assert props["AlarmName"] == {"Fn::Sub": "${ProjectName}-${Environment}-P2-warning-kb-zero-hit"}
    assert props["Threshold"] == {"Ref": "KbZeroHitWarningThreshold"}
    assert "【警告】" in props["AlarmDescription"]
    assert "§5.8" in props["AlarmDescription"]
    _assert_zero_hit_alarm_common(props)


def test_zero_hit_incident_alarm_is_p1_with_incident_threshold():
    alarm = _monitoring()["Resources"]["KbZeroHitAlarm"]
    assert alarm["Type"] == "AWS::CloudWatch::Alarm"
    props = alarm["Properties"]
    assert props["AlarmName"] == {"Fn::Sub": "${ProjectName}-${Environment}-P1-kb-zero-hit"}
    assert props["Threshold"] == {"Ref": "KbZeroHitIncidentThreshold"}
    assert "【インシデント】" in props["AlarmDescription"]
    assert "§5.8" in props["AlarmDescription"]
    _assert_zero_hit_alarm_common(props)


def test_zero_hit_alarm_names_are_distinct():
    resources = _monitoring()["Resources"]
    names = {
        resources["KbZeroHitWarningAlarm"]["Properties"]["AlarmName"]["Fn::Sub"],
        resources["KbZeroHitAlarm"]["Properties"]["AlarmName"]["Fn::Sub"],
    }
    assert len(names) == 2


def test_zero_hit_thresholds_have_warning_one_and_incident_two():
    params = _monitoring()["Parameters"]
    assert params["KbZeroHitWarningThreshold"]["Default"] == 1
    assert params["KbZeroHitWarningThreshold"]["MinValue"] == 1
    assert params["KbZeroHitIncidentThreshold"]["Default"] == 2
    assert params["KbZeroHitIncidentThreshold"]["MinValue"] == 1
    assert "KbZeroHitWindowSeconds" not in params
    assert "KbZeroHitThreshold" not in params


def test_no_hardcoded_account_ids_or_sns_arns_in_zero_hit_resources():
    text = (ROOT / "infrastructure" / "sam" / "monitoring-template.yaml").read_text()
    start = text.index("KbZeroHitFilter:")
    end = text.index("  # ------------------------------------------------------------------\n  # Logs Insights")
    block = text[start:end]
    assert not re.search(r"\b\d{12}\b", block)
    assert "arn:aws:sns" not in block
