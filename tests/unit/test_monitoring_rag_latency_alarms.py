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


def _sub(value):
    return value["Fn::Sub"] if isinstance(value, dict) else value


def test_latency_metric_reads_answered_and_failed_requests_from_the_rag_log(resources):
    props = resources["RagRequestLatencyFilter"]["Properties"]
    assert _sub(props["LogGroupName"]) == "/aws/lambda/${RagFunctionName}"
    # 入力の誤りなどの 4xx は速いので入れない。回答した 200 と、失敗した 500 以上だけ
    assert props["FilterPattern"] == (
        '{ $.event = "rag_request" && ($.statusCode = 200 || $.statusCode >= 500) && $.latencyMs >= 0 }')
    metric = props["MetricTransformations"][0]
    assert _sub(metric["MetricNamespace"]) == "${ProjectName}/Rag"
    assert metric["MetricName"] == "RequestLatencyMs" and metric["MetricValue"] == "$.latencyMs"
    # 0 を既定値にすると、質問の無い時間帯の 0 が混ざって p90 が下がる
    assert "DefaultValue" not in metric


def test_p90_alarm_uses_the_request_metric_not_the_lambda_duration(resources):
    props = resources["RagDurationP90Alarm"]["Properties"]
    assert _sub(props["AlarmName"]) == "${ProjectName}-${Environment}-P2-rag-duration-p90"
    assert _sub(props["Namespace"]) == "${ProjectName}/Rag"
    assert props["MetricName"] == "RequestLatencyMs"
    assert "Dimensions" not in props  # ログから作る数字には次元が無い
    assert (props["ExtendedStatistic"], props["Period"], props["EvaluationPeriods"]) == ("p90", 900, 1)
    assert props["Threshold"] == "RagDurationP90ThresholdMs"
    assert props["TreatMissingData"] == "notBreaching"


def test_the_25_second_alarm_is_an_early_warning_and_real_failures_stay_p1(resources):
    props = resources["RagDurationMaxAlarm"]["Properties"]
    assert _sub(props["AlarmName"]) == "${ProjectName}-${Environment}-P2-rag-duration-max"
    # 1 回の実行の最大は Lambda の数字のまま（行を出せずに制限時間で切れた実行も拾う）
    # 最大値も質問の 1 行から数える（Lambda の Duration は見出し生成の実行を含む。2026-11-24 mona の指摘）
    assert _sub(props["Namespace"]) == "${ProjectName}/Rag"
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
