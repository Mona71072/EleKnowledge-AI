"""Lambda のログのバックアップ（chat-archive-template.yaml）: 対象・置き場所・権限の狭さを確かめる（2026-12-14）。"""
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]


class _Loader(yaml.SafeLoader):
    """CloudFormation の短縮形（!Sub など）を、中身の値として読む。"""


def _tagged(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return {suffix: loader.construct_scalar(node)}
    if isinstance(node, yaml.SequenceNode):
        return {suffix: loader.construct_sequence(node, deep=True)}
    return {suffix: loader.construct_mapping(node, deep=True)}


_Loader.add_multi_constructor("!", _tagged)
TEMPLATE = yaml.load((ROOT / "infrastructure/sam/chat-archive-template.yaml").read_text(encoding="utf-8"), Loader=_Loader)
RES = TEMPLATE["Resources"]

STREAMS = {"RagLogBackupStream": "rag", "RagStreamLogBackupStream": "rag-stream"}


def _of_type(type_name):
    return {k: v for k, v in RES.items() if v["Type"] == type_name}


def _statements(role):
    out = []
    for policy in RES[role]["Properties"]["Policies"]:
        out.extend(policy["PolicyDocument"]["Statement"])
    return out


def test_backup_covers_rag_and_rag_stream_only():
    filters = _of_type("AWS::Logs::SubscriptionFilter")
    groups = sorted(f["Properties"]["LogGroupName"]["Sub"] for f in filters.values())
    assert groups == ["/aws/lambda/rag-${Environment}", "/aws/lambda/rag-stream-${Environment}"]
    assert set(_of_type("AWS::KinesisFirehose::DeliveryStream")) == set(STREAMS)
    for f in filters.values():
        assert f["Properties"]["FilterPattern"] == ""  # 全部の行を残す
        assert f["Condition"] == "BackupLambdaLogs"


def test_streams_write_under_logs_prefix_with_timestamps_kept():
    for logical, fn in STREAMS.items():
        dest = RES[logical]["Properties"]["ExtendedS3DestinationConfiguration"]
        prefix = dest["Prefix"]["Sub"]
        assert prefix.startswith(f"logs/lambda/{fn}-${{Environment}}/")
        # aws/lambda/ は失敗の通知（ArchiveFailureEventRule）の対象。ここに書くと通知が鳴る
        assert not prefix.startswith("aws/lambda/")
        assert dest["ErrorOutputPrefix"]["Sub"].startswith("logs/errors/")
        assert dest["CompressionFormat"] == "GZIP"
        processors = [p["Type"] for p in dest["ProcessingConfiguration"]["Processors"]]
        assert processors == ["Decompression", "AppendDelimiterToRecord"]
        # 本文だけの取り出しは使わない（print の行の時刻が消えるため）
        assert "CloudWatchLogProcessing" not in processors


def test_failure_notification_still_watches_only_aws_lambda_prefix():
    keys = RES["ArchiveFailureEventRule"]["Properties"]["EventPattern"]["detail"]["object"]["key"]
    assert keys == [{"prefix": "aws/lambda/"}]


def test_firehose_role_can_write_only_logs_prefix():
    statements = _statements("LogBackupDeliveryRole")
    object_statements = [s for s in statements if any(a in ("s3:PutObject", "s3:GetObject") for a in s["Action"])]
    assert len(object_statements) == 1
    assert object_statements[0]["Resource"] == {"Sub": "arn:aws:s3:::${ArchiveBucket}/logs/*"}
    actions = {a for s in statements for a in s["Action"]}
    assert actions == {
        "s3:PutObject", "s3:GetObject", "s3:AbortMultipartUpload",
        "s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads",
    }
    assert "s3:DeleteObject" not in actions
    trust = RES["LogBackupDeliveryRole"]["Properties"]["AssumeRolePolicyDocument"]["Statement"][0]
    assert trust["Principal"] == {"Service": "firehose.amazonaws.com"}
    assert trust["Condition"] == {"StringEquals": {"sts:ExternalId": {"Ref": "AWS::AccountId"}}}


def test_logs_role_can_only_put_to_the_two_streams():
    statements = _statements("LogBackupSubscriptionRole")
    assert len(statements) == 1
    assert sorted(statements[0]["Action"]) == ["firehose:PutRecord", "firehose:PutRecordBatch"]
    assert statements[0]["Resource"] == [{"GetAtt": f"{k}.Arn"} for k in STREAMS]
    trust = RES["LogBackupSubscriptionRole"]["Properties"]["AssumeRolePolicyDocument"]["Statement"][0]
    assert trust["Principal"] == {"Service": "logs.amazonaws.com"}
    assert "aws:SourceArn" in trust["Condition"]["StringLike"]


def test_backup_can_be_turned_off_per_environment():
    # 既定は止める。ロググループが無い環境（rag-stream を使っていない prd など）で配備が失敗しないように
    assert TEMPLATE["Parameters"]["LambdaLogBackup"]["Default"] == "disabled"
    for logical in ("LogBackupDeliveryRole", "LogBackupSubscriptionRole", *STREAMS,
                    *(f"{k}Subscription" for k in STREAMS)):
        assert RES[logical]["Condition"] == "BackupLambdaLogs", logical


def test_logs_prefix_has_no_lifecycle_rule():
    # 2026-12-14 itai: logs/ は移し替え・期限切れの規則を付けない（量が小さく、Glacier では読むのに戻しが要る）
    rules = RES["ArchiveBucket"]["Properties"]["LifecycleConfiguration"]["Rules"]
    assert all(not r.get("Prefix", "").startswith("logs") for r in rules)
    assert all(r.get("Prefix") for r in rules)  # バケット全体にかかる規則も無い
