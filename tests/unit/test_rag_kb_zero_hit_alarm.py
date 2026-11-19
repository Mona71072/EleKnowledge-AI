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
def test_zero_hit_metric_filter_counts_normal_not_found_on_rag_log_group():
    res = _monitoring()["Resources"]["KbZeroHitFilter"]
    assert res["Type"] == "AWS::Logs::MetricFilter"
    props = res["Properties"]
    assert props["LogGroupName"] == {"Fn::Sub": "/aws/lambda/${RagFunctionName}"}
    assert props["FilterPattern"] == (
        '{ $.event = "rag_request" && $.responseType = "not_found" && $.mode = "normal" }'
    )
    metric = props["MetricTransformations"][0]
    assert metric["MetricName"] == "KbNormalNotFoundRequests"
    assert metric["MetricNamespace"] == {"Fn::Sub": "${ProjectName}/Rag"}
    assert metric["MetricValue"] == "1"


def test_zero_hit_alarm_watches_the_filter_metric_and_notifies_alert_topic():
    alarm = _monitoring()["Resources"]["KbZeroHitAlarm"]
    assert alarm["Type"] == "AWS::CloudWatch::Alarm"
    props = alarm["Properties"]
    assert props["AlarmName"] == {"Fn::Sub": "${ProjectName}-${Environment}-P1-kb-zero-hit"}
    assert props["MetricName"] == "KbNormalNotFoundRequests"
    assert props["Namespace"] == {"Fn::Sub": "${ProjectName}/Rag"}
    assert props["Statistic"] == "Sum"
    assert props["Period"] == {"Ref": "KbZeroHitWindowSeconds"}
    assert props["EvaluationPeriods"] == 1
    assert props["Threshold"] == {"Ref": "KbZeroHitThreshold"}
    assert props["ComparisonOperator"] == "GreaterThanOrEqualToThreshold"
    assert props["TreatMissingData"] == "notBreaching"
    assert props["AlarmActions"] == [{"Ref": "AlertTopic"}]
    assert props["OKActions"] == [{"Ref": "AlertTopic"}]


def test_zero_hit_threshold_and_window_have_sensible_defaults():
    params = _monitoring()["Parameters"]
    assert params["KbZeroHitThreshold"]["Default"] == 5
    assert params["KbZeroHitThreshold"]["MinValue"] == 1
    assert params["KbZeroHitWindowSeconds"]["Default"] == 900
    assert 900 in params["KbZeroHitWindowSeconds"]["AllowedValues"]


def test_no_hardcoded_account_ids_or_sns_arns_in_zero_hit_resources():
    text = (ROOT / "infrastructure" / "sam" / "monitoring-template.yaml").read_text()
    start = text.index("KbZeroHitFilter:")
    end = text.index("  # ------------------------------------------------------------------\n  # Logs Insights")
    block = text[start:end]
    assert not re.search(r"\b\d{12}\b", block)
    assert "arn:aws:sns" not in block
