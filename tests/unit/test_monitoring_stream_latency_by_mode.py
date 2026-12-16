"""ストリーミング回答の時間の数字を mode で分ける（monitoring-template）。設計 docs/design-2026-11-20-rag-streaming.md 10 章 L10。

- 関数の Duration は mode で分けられない。法令のストリーム（生成だけで 15〜23 秒）が流れると、
  通常モード用の 20 秒の p90 に混ざって鳴り続ける
- 通常モードは rag_request 行（mode = "normal"）から StreamLatencyMs を作り、p90 のアラームはこれを見る
- 法令は StreamLawLatencyMs に数字だけためる。アラームは置かない（2 週間の実績を見てから決める）
- mode の無い行は、どちらにも入らない（!= は使わない）
"""
import importlib.util
import pathlib

import pytest

NAMESPACE = "${ProjectName}/${Environment}/Rag"
STREAM_LOG_GROUP = "/aws/lambda/${RagStreamFunctionName}"


def _pattern(mode):
    return ('{ $.event = "rag_request" && $.streamed IS TRUE && $.mode = "' + mode + '" '
            '&& ($.statusCode = 200 || $.statusCode >= 500) && $.latencyMs >= 0 }')


@pytest.fixture(scope="module")
def resources():
    from test_iam_function_permissions import _template
    return _template("monitoring-template.yaml")["Resources"]


def _sub(value):
    return value["Fn::Sub"] if isinstance(value, dict) else value


@pytest.mark.parametrize("name, mode, metric_name", [
    ("RagStreamLatencyFilter", "normal", "StreamLatencyMs"),
    ("RagStreamLawLatencyFilter", "law", "StreamLawLatencyMs"),
])
def test_stream_latency_filters_split_the_rag_request_line_by_mode(resources, name, mode, metric_name):
    body = resources[name]
    assert body["Type"] == "AWS::Logs::MetricFilter"
    assert body["Condition"] == "HasRagStream"
    props = body["Properties"]
    assert _sub(props["LogGroupName"]) == STREAM_LOG_GROUP
    # 回答した 200 と失敗した 500 以上だけ（対象外の 403・入力の誤りは速いので入れない）
    assert props["FilterPattern"] == _pattern(mode)
    # mode の無い行を拾う書き方（!=）にしない
    assert "!=" not in props["FilterPattern"]
    metric = props["MetricTransformations"][0]
    assert (_sub(metric["MetricNamespace"]), metric["MetricName"]) == (NAMESPACE, metric_name)
    assert metric["MetricValue"] == "$.latencyMs" and metric["Unit"] == "Milliseconds"
    # 0 を既定値にすると p90 が下がる
    assert "DefaultValue" not in metric


def test_stream_latency_uses_the_same_namespace_as_the_sync_latency(resources):
    sync = resources["RagRequestLatencyFilter"]["Properties"]["MetricTransformations"][0]
    for name in ("RagStreamLatencyFilter", "RagStreamLawLatencyFilter"):
        metric = resources[name]["Properties"]["MetricTransformations"][0]
        assert _sub(metric["MetricNamespace"]) == _sub(sync["MetricNamespace"]) == NAMESPACE


def test_stream_first_text_and_answer_lost_metrics_are_environment_scoped(resources):
    for filter_name, alarm_name, metric_name in (
        ("RagStreamFirstTextFilter", "RagStreamFirstTextP90Alarm", "StreamFirstTextMs"),
        ("RagStreamAnswerLostFilter", "RagStreamAnswerLostAlarm", "StreamAnswerLost"),
    ):
        metric = resources[filter_name]["Properties"]["MetricTransformations"][0]
        alarm = resources[alarm_name]["Properties"]
        assert metric["MetricName"] == alarm["MetricName"] == metric_name
        assert _sub(metric["MetricNamespace"]) == _sub(alarm["Namespace"]) == NAMESPACE


def test_stream_p90_alarm_reads_the_normal_mode_metric_only(resources):
    props = resources["RagStreamDurationP90Alarm"]["Properties"]
    metric = resources["RagStreamLatencyFilter"]["Properties"]["MetricTransformations"][0]
    assert (_sub(props["Namespace"]), props["MetricName"]) == (_sub(metric["MetricNamespace"]), metric["MetricName"])
    assert "Dimensions" not in props  # ログから作る数字には次元が無い
    # 評価の形は 2026-12-03 の見直し（#254）のまま
    assert (props["ExtendedStatistic"], props["Period"]) == ("p90", 300)
    assert (props["EvaluationPeriods"], props["DatapointsToAlarm"]) == (12, 3)
    assert props["EvaluationWindow"] == {"WallClockWindow": {"Timezone": "UTC"}}
    assert props["Threshold"] == "RagStreamDurationP90ThresholdMs"
    assert props["ComparisonOperator"] == "GreaterThanThreshold"
    assert props["TreatMissingData"] == "notBreaching"
    assert "OKActions" not in props
    assert "mode=normal" in props["AlarmDescription"] and "rag-stream-latency" in props["AlarmDescription"]


def test_law_stream_latency_has_no_alarm_yet(resources):
    alarms = [name for name, body in resources.items()
              if body["Type"] == "AWS::CloudWatch::Alarm"
              and body["Properties"].get("MetricName") == "StreamLawLatencyMs"]
    assert alarms == []
    normal = [name for name, body in resources.items()
              if body["Type"] == "AWS::CloudWatch::Alarm"
              and body["Properties"].get("MetricName") == "StreamLatencyMs"]
    assert normal == ["RagStreamDurationP90Alarm"]


def test_alarms_not_split_by_mode_are_unchanged(resources):
    dimensions = [{"Name": "FunctionName", "Value": "RagStreamFunctionName"}]  # 読み込みで !Ref は名前だけになる
    longest = resources["RagStreamDurationMaxAlarm"]["Properties"]
    assert (longest["Namespace"], longest["MetricName"], longest["Statistic"]) == ("AWS/Lambda", "Duration", "Maximum")
    assert longest["Dimensions"] == dimensions
    errors = resources["RagStreamErrorsAlarm"]["Properties"]
    assert (errors["Namespace"], errors["MetricName"], errors["Statistic"]) == ("AWS/Lambda", "Errors", "Sum")
    assert errors["Dimensions"] == dimensions
    lost = resources["RagStreamAnswerLostFilter"]["Properties"]
    assert lost["FilterPattern"] == '{ $.event = "rag_request" && $.streamed IS TRUE && $.statusCode >= 500 }'
    first = resources["RagStreamFirstTextFilter"]["Properties"]
    assert first["FilterPattern"] == '{ $.event = "rag_request" && $.streamed IS TRUE && $.firstDeltaMs >= 0 }'


def test_the_saved_query_shows_the_rows_the_stream_alarm_counts(resources):
    body = resources["QueryRagStreamLatency"]
    assert body["Condition"] == "HasRagStream"
    query = body["Properties"]
    assert _sub(query["Name"]) == "${ProjectName}/${Environment}/rag-stream-latency"
    assert [_sub(name) for name in query["LogGroupNames"]] == [STREAM_LOG_GROUP]
    text = query["QueryString"]
    # Logs Insights では JSON の true を 1 として比べる（共有 dev の実ログで確認）
    for condition in ('event = "rag_request"', "streamed = 1", 'mode = "normal"', "statusCode = 200",
                      "statusCode >= 500", "latencyMs >= 0"):
        assert condition in text
    assert "sort latencyMs desc" in text


def test_the_server_always_logs_normal_or_law_as_mode():
    """フィルターが読む mode は、rag_request 行に必ず normal か law で出る（無い・別の値にならない）。"""
    path = pathlib.Path(__file__).resolve().parents[2] / "lambda" / "rag" / "rag-function" / "telemetry.py"
    spec = importlib.util.spec_from_file_location("telemetry_for_stream_mode", path)
    telemetry = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(telemetry)
    assert telemetry.request_mode_of({"body": '{"query": "x", "mode": "law"}'}) == "law"
    for body in ('{"query": "x"}', '{"query": "x", "mode": "spec"}', '{"mode": "LAW"}', "not json", None, "[]"):
        assert telemetry.request_mode_of({"body": body}) == "normal", body
