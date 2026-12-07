"""監視テンプレートのアラームの通知の決まり（2026-12-03 の見直し）。

- アラーム名に P1 / P2 を入れる（通知メールの件名で優先度が分かるように）
- P1 は ALARM と復旧（OK）の両方を通知する。P2 は ALARM だけを通知する
  （共有 dev の 30 日の通知 134 通のうち 67 通が復旧で、P2 の復旧 33 通のうち 32 通は遅延の P2 だった）
- p90 のアラームは 1 件の遅い回答で鳴らさない。件数の少ない時間帯の p90 は最大値と同じになるので、
  「5 分ごとの p90 がしきい値超えの 5 分が、直近 1 時間に 3 つ以上」で鳴らす
"""
import pytest


@pytest.fixture(scope="module")
def alarms():
    from test_iam_function_permissions import _template
    resources = _template("monitoring-template.yaml")["Resources"]
    return {name: body["Properties"] for name, body in resources.items()
            if body["Type"] == "AWS::CloudWatch::Alarm"}


def _name(props):
    value = props["AlarmName"]
    return value["Fn::Sub"] if isinstance(value, dict) else value


def _priority(props):
    name = _name(props)
    if "-P1-" in name:
        return "P1"
    if "-P2-" in name:
        return "P2"
    return None


def test_every_alarm_has_a_priority_in_its_name(alarms):
    assert alarms
    assert [name for name, props in alarms.items() if _priority(props) is None] == []


def test_every_alarm_notifies_the_alert_topic(alarms):
    for name, props in alarms.items():
        assert props["AlarmActions"] == ["AlertTopic"], name


def test_p1_notifies_recovery_and_p2_does_not(alarms):
    for name, props in alarms.items():
        if _priority(props) == "P1":
            assert props.get("OKActions") == ["AlertTopic"], name
        else:
            assert "OKActions" not in props, name


# 別のスタックのアラームにも同じ決まり（P2 は復旧を通知しない）を当てる。
# security-waf の P1（waf-blocked-requests-P1）は名前の形と通知先（WAF 用のトピック）が違うので、
# ここでは P2 の決まりだけを確かめる
OTHER_TEMPLATES_WITH_ALARMS = ("security-waf-template.yaml",)


@pytest.mark.parametrize("template", OTHER_TEMPLATES_WITH_ALARMS)
def test_p2_in_other_stacks_does_not_notify_recovery(template):
    from test_iam_function_permissions import _template
    resources = _template(template)["Resources"]
    other = {name: body["Properties"] for name, body in resources.items() if body["Type"] == "AWS::CloudWatch::Alarm"}
    p2 = {name: props for name, props in other.items() if "-P2-" in _name(props)}
    assert p2, template  # 集め方が壊れて「対象 0 件で通る」ことを防ぐ
    for name, props in p2.items():
        assert props.get("AlarmActions"), name
        assert "OKActions" not in props, name


def test_p90_alarms_do_not_fire_on_one_slow_request(alarms):
    p90 = {name: props for name, props in alarms.items() if props.get("ExtendedStatistic") == "p90"}
    assert set(p90) == {"RagDurationP90Alarm", "RagStreamDurationP90Alarm", "RagStreamFirstTextP90Alarm"}
    for name, props in p90.items():
        assert (props["Period"], props["EvaluationPeriods"], props["DatapointsToAlarm"]) == (300, 12, 3), name
        assert props["TreatMissingData"] == "notBreaching", name
        # 5 分に揃えた直近 12 区切りだけを見る。既定のスライドの窓は、区切りが欠けると 1 時間より前の
        # データも使い、窓の外の超過を数えることがある（CloudWatch「alarms-and-missing-data」）
        assert props["EvaluationWindow"] == {"WallClockWindow": {"Timezone": "UTC"}}, name
