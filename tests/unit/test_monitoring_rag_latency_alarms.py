"""同期の回答（POST /rag/query）の時間のアラーム（monitoring-template）。2026-11-24 の見直し。

- p90 は、質問の 1 行（rag_request の latencyMs）から計算する。Lambda の Duration は、同じ関数で動く
  見出しの生成（短い非同期の実行）が混ざって低く出る
- 25 秒超えは P2。実際に失敗した時（29 秒超えの 504）は P1-rag-api-5xx が鳴る
"""
import pytest


@pytest.fixture(scope="module")
def resources():
    from test_iam_function_permissions import _template
    return _template("monitoring-template.yaml")["Resources"]


# 環境を名前空間に入れる。ログから作る数字には次元が無いので、同じアカウント・リージョンに dev と prd を
# 既定の ProjectName のまま配備すると、名前空間が同じだと両方の値が混ざる（2026-11-25 mona の指摘）
LATENCY_NAMESPACE = "${ProjectName}/${Environment}/Rag"


def _sub(value):
    return value["Fn::Sub"] if isinstance(value, dict) else value


def test_latency_metric_reads_answered_and_failed_requests_from_the_rag_log(resources):
    props = resources["RagRequestLatencyFilter"]["Properties"]
    assert _sub(props["LogGroupName"]) == "/aws/lambda/${RagFunctionName}"
    # 入力の誤りなどの 4xx は速いので入れない。回答した 200 と、失敗した 500 以上だけ
    assert props["FilterPattern"] == (
        '{ $.event = "rag_request" && $.route = "/rag/query" '
        '&& ($.statusCode = 200 || $.statusCode >= 500) && $.latencyMs >= 0 }')
    metric = props["MetricTransformations"][0]
    assert _sub(metric["MetricNamespace"]) == LATENCY_NAMESPACE
    assert metric["MetricName"] == "RequestLatencyMs" and metric["MetricValue"] == "$.latencyMs"
    # 0 を既定値にすると、質問の無い時間帯の 0 が混ざって p90 が下がる
    assert "DefaultValue" not in metric


def test_p90_alarm_uses_the_request_metric_not_the_lambda_duration(resources):
    props = resources["RagDurationP90Alarm"]["Properties"]
    assert _sub(props["AlarmName"]) == "${ProjectName}-${Environment}-P2-rag-duration-p90"
    assert _sub(props["Namespace"]) == LATENCY_NAMESPACE
    assert props["MetricName"] == "RequestLatencyMs"
    assert "Dimensions" not in props  # ログから作る数字には次元が無い
    assert (props["ExtendedStatistic"], props["Period"], props["EvaluationPeriods"]) == ("p90", 900, 1)
    assert props["Threshold"] == "RagDurationP90ThresholdMs"
    assert props["TreatMissingData"] == "notBreaching"


def test_the_25_second_alarm_is_an_early_warning_and_real_failures_stay_p1(resources):
    props = resources["RagDurationMaxAlarm"]["Properties"]
    assert _sub(props["AlarmName"]) == "${ProjectName}-${Environment}-P2-rag-duration-max"
    # 最大値も質問の 1 行から数える（Lambda の Duration は見出し生成の実行を含む。2026-11-24 mona の指摘）。
    # 行を出せずに制限時間で切れた実行はここでは拾わない。その時は P1-rag-api-5xx が鳴る
    assert _sub(props["Namespace"]) == LATENCY_NAMESPACE
    assert (props["MetricName"], props["Statistic"]) == ("RequestLatencyMs", "Maximum")
    assert "Dimensions" not in props
    assert props["Threshold"] == "RagDurationMaxThresholdMs"
    assert "P1-rag-api-5xx" in props["AlarmDescription"]
    # 実際に失敗した時の即時対応のアラームは残っている
    failure = resources["RagApi5xxAlarm"]["Properties"]
    assert _sub(failure["AlarmName"]) == "${ProjectName}-${Environment}-P1-rag-api-5xx"
    # 名前に rag-duration を含む P1 は無い（管理画面のインシデントは P1- で始まる名前を数える）
    names = [_sub(body["Properties"]["AlarmName"]) for body in resources.values()
             if body["Type"] == "AWS::CloudWatch::Alarm"]
    assert not [name for name in names if "-P1-rag-duration" in name]


def test_latency_metric_is_separated_by_environment(resources):
    """フィルターと 2 つのアラームが、環境を含む同じ名前空間・同じ名前を使う。

    どれか 1 つでもずれると、アラームは値の入らない時系列を見て鳴らなくなる。
    """
    metric = resources["RagRequestLatencyFilter"]["Properties"]["MetricTransformations"][0]
    written = (_sub(metric["MetricNamespace"]), metric["MetricName"])
    assert "${Environment}" in written[0]
    for name in ("RagDurationP90Alarm", "RagDurationMaxAlarm"):
        props = resources[name]["Properties"]
        assert (_sub(props["Namespace"]), props["MetricName"]) == written
    # 同じ名前の数字を、環境の入らない名前空間に書くフィルターが残っていない
    for body in resources.values():
        if body["Type"] != "AWS::Logs::MetricFilter":
            continue
        for item in body["Properties"]["MetricTransformations"]:
            if item["MetricName"] == "RequestLatencyMs":
                assert _sub(item["MetricNamespace"]) == LATENCY_NAMESPACE


def test_the_saved_query_shows_the_same_rows_the_alarms_count(resources):
    """アラームの説明が案内する保存クエリは、フィルターと同じ条件の行を出す。"""
    query = resources["QueryRagRequestLatency"]["Properties"]
    assert _sub(query["Name"]) == "${ProjectName}/${Environment}/rag-request-latency"
    assert [_sub(name) for name in query["LogGroupNames"]] == ["/aws/lambda/${RagFunctionName}"]
    text = query["QueryString"]
    for condition in ('event = "rag_request"', 'route = "/rag/query"', "statusCode = 200", "statusCode >= 500",
                      "latencyMs >= 0"):
        assert condition in text
    assert "sort latencyMs desc" in text
    for name in ("RagDurationP90Alarm", "RagDurationMaxAlarm"):
        assert "rag-request-latency" in resources[name]["Properties"]["AlarmDescription"]


def test_latency_filter_matches_what_the_rag_function_logs():
    """フィルターの条件に使う項目名（event・route・statusCode・latencyMs）は、rag_request 行の実際の項目と同じ。"""
    import importlib.util
    import pathlib
    path = pathlib.Path(__file__).resolve().parents[2] / "lambda" / "rag" / "rag-function" / "telemetry.py"
    spec = importlib.util.spec_from_file_location("telemetry_for_latency_filter", path)
    telemetry = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(telemetry)
    row = telemetry.common_fields("rag_request", request_id="r", route="/rag/query", status_code=200, started_at=None)
    assert (row["event"], row["route"], row["statusCode"]) == ("rag_request", "/rag/query", 200)
    assert "latencyMs" in row
