"""同期の回答（POST /rag/query）の時間のアラーム（monitoring-template）。2026-11-24 の見直し。

- p90 は、質問の 1 行（rag_request の latencyMs）から計算する。Lambda の Duration は、同じ関数で動く
  見出しの生成（短い非同期の実行）が混ざって低く出る
- 25 秒超えは P2。実際に失敗した時（29 秒超えの 504）は P1-rag-api-5xx が鳴る

2026-12-03 の見直し（共有 dev の 30 日の実ログで再現）:
- 1 件の遅い質問では鳴らさない。「5 分ごとの p90 が 20 秒超」の 5 分が、直近 1 時間に 3 つ以上で鳴らす
- 25 秒超えの最大値のアラームは外す（1 件ごとに鳴り、p90 と 2 本そろって鳴っていた。失敗は P1-rag-api-5xx）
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
    assert props["LogGroupName"] == [
            "HasRagFunctionName",
            "/aws/lambda/${RagFunctionName}",
            "/aws/lambda/rag-${Environment}",
        ]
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
    assert props["ExtendedStatistic"] == "p90"
    assert props["Threshold"] == "RagDurationP90ThresholdMs"
    assert props["TreatMissingData"] == "notBreaching"


def test_p90_alarm_needs_slowness_that_lasts_not_one_slow_question(resources):
    """5 分ごとの p90 が超えた 5 分が、直近 1 時間（12 区切り）に 3 つ以上で鳴る。

    15 分に 1〜2 件しか質問が無いと p90 は最大値と同じになり、間が空いた後の 1 問目だけで鳴っていた
    （共有 dev の 30 日でアラーム 29 回。この条件の再現では 2 回で、遅い質問が 1 時間に 3 件以上続いた 2 回は両方捕まえる）。
    """
    props = resources["RagDurationP90Alarm"]["Properties"]
    assert (props["Period"], props["EvaluationPeriods"], props["DatapointsToAlarm"]) == (300, 12, 3)
    assert props["Period"] * props["EvaluationPeriods"] == 3600
    assert "1 件の遅い質問では鳴らない" in props["AlarmDescription"]


def test_no_single_request_alarm_remains_and_real_failures_stay_p1(resources):
    # 25 秒超えの最大値のアラームは外した。1 件ごとに鳴り、p90 と 2 本そろって鳴っていた
    assert "RagDurationMaxAlarm" not in resources
    rag_latency_alarms = [name for name, body in resources.items()
                          if body["Type"] == "AWS::CloudWatch::Alarm"
                          and body["Properties"].get("MetricName") == "RequestLatencyMs"]
    assert rag_latency_alarms == ["RagDurationP90Alarm"]
    assert "P1-rag-api-5xx" in resources["RagDurationP90Alarm"]["Properties"]["AlarmDescription"]
    # 実際に失敗した時の即時対応のアラームは残っている
    failure = resources["RagApi5xxAlarm"]["Properties"]
    assert _sub(failure["AlarmName"]) == "${ProjectName}-${Environment}-P1-rag-api-5xx"
    # 名前に rag-duration を含む P1 は無い（管理画面のインシデントは P1- で始まる名前を数える）
    names = [_sub(body["Properties"]["AlarmName"]) for body in resources.values()
             if body["Type"] == "AWS::CloudWatch::Alarm"]
    assert not [name for name in names if "-P1-rag-duration" in name]


def test_latency_metric_is_separated_by_environment(resources):
    """フィルターとアラームが、環境を含む同じ名前空間・同じ名前を使う。

    どれか 1 つでもずれると、アラームは値の入らない時系列を見て鳴らなくなる。
    """
    metric = resources["RagRequestLatencyFilter"]["Properties"]["MetricTransformations"][0]
    written = (_sub(metric["MetricNamespace"]), metric["MetricName"])
    assert "${Environment}" in written[0]
    props = resources["RagDurationP90Alarm"]["Properties"]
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
    assert query["LogGroupNames"] == [resources["RagRequestLatencyFilter"]["Properties"]["LogGroupName"]]
    text = query["QueryString"]
    for condition in ('event = "rag_request"', 'route = "/rag/query"', "statusCode = 200", "statusCode >= 500",
                      "latencyMs >= 0"):
        assert condition in text
    assert "sort latencyMs desc" in text
    assert "rag-request-latency" in resources["RagDurationP90Alarm"]["Properties"]["AlarmDescription"]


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
