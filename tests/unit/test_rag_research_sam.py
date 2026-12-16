"""The RAG research mode is dev-only, off by default, and role-separated."""

import json

import pytest


@pytest.fixture(scope="module")
def template():
    from test_iam_function_permissions import _template
    return _template("research-template.yaml")


def _function(template, name):
    return template["Resources"][name]["Properties"]


def _actions(template, function_name):
    from test_iam_function_permissions import _policies, _policy_actions, _role_for_function
    role = _role_for_function(template, function_name)
    return _policy_actions(_policies(template, role))


def test_gateway_errors_have_cors_without_changing_auth_or_status(template):
    api = _function(template, "ResearchApi")
    for response_type in ("DEFAULT_4XX", "DEFAULT_5XX"):
        response = api["GatewayResponses"][response_type]
        assert "StatusCode" not in response
        headers = response["ResponseParameters"]["Headers"]
        assert headers["Access-Control-Allow-Origin"] == api["Cors"]["AllowOrigin"]
        assert headers["Access-Control-Allow-Headers"] == api["Cors"]["AllowHeaders"]
    assert api["Auth"]["DefaultAuthorizer"] == "CognitoAuthorizer"
    assert api["Auth"]["AddDefaultAuthorizerToCorsPreflight"] is False
    assert api["Auth"]["ResourcePolicy"]["IpRangeWhitelist"] == "AllowedIPList"


def test_research_mode_is_off_by_default_and_resources_are_dev_conditional(template):
    parameter = template["Parameters"]["ResearchModeEnabled"]
    assert parameter["Default"] == "off"
    assert parameter["AllowedValues"] == ["off", "beta", "on"]
    condition = json.dumps(template["Conditions"]["ResearchEnabled"])
    assert "Environment" in condition and "dev" in condition
    assert "ResearchModeEnabled" in condition and "off" in condition

    for name in (
        "ResearchJobsTable", "ResearchFailureQueue", "ResearchApiRole",
        "ResearchWorkerRole", "ResearchApiFunction", "ResearchWorker",
        "ResearchApi", "ResearchApiWebAclAssociation",
    ):
        assert template["Resources"][name]["Condition"] == "ResearchEnabled"


def test_jobs_table_has_expiry_and_user_session_index(template):
    table = _function(template, "ResearchJobsTable")
    assert table["BillingMode"] == "PAY_PER_REQUEST"
    assert table["KeySchema"] == [{"AttributeName": "pk", "KeyType": "HASH"}]
    assert table["TimeToLiveSpecification"] == {"AttributeName": "ttl", "Enabled": True}
    assert table["SSESpecification"]["SSEEnabled"] is True
    index = table["GlobalSecondaryIndexes"][0]
    assert index["IndexName"] == "userId-createdAt-index"
    assert [key["AttributeName"] for key in index["KeySchema"]] == ["userId", "createdAt"]


def test_api_routes_and_role_are_separate_from_bedrock_worker(template):
    api = _function(template, "ResearchApiFunction")
    routes = {(event["Properties"]["Method"], event["Properties"]["Path"])
              for event in api["Events"].values()}
    assert routes == {
        ("POST", "/rag/research"),
        ("GET", "/rag/research/{jobId}"),
        ("GET", "/rag/research"),
        ("GET", "/rag/research/quota"),
    }
    assert "BedrockModelId" not in api["Environment"]["Variables"]
    assert "bedrock:InvokeModel" not in _actions(template, "ResearchApiFunction")
    assert "bedrock:Retrieve" not in _actions(template, "ResearchApiFunction")
    assert "lambda:InvokeFunction" in _actions(template, "ResearchApiFunction")
    assert {"dynamodb:TransactWriteItems", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"}.issubset(
        _actions(template, "ResearchApiFunction")
    )
    assert all(event["Properties"]["RestApiId"] == "ResearchApi" for event in api["Events"].values())


def test_worker_is_async_only_bounded_and_has_failure_destination(template):
    worker = _function(template, "ResearchWorker")
    assert worker["Handler"] == "research_worker.lambda_handler"
    assert "Events" not in worker
    assert worker["ReservedConcurrentExecutions"] == "WorkerReservedConcurrency"
    assert worker["EventInvokeConfig"]["MaximumRetryAttempts"] == 0
    assert worker["EventInvokeConfig"]["MaximumEventAgeInSeconds"] == 120
    destination = worker["EventInvokeConfig"]["DestinationConfig"]["OnFailure"]
    assert destination["Type"] == "SQS"
    assert destination["Destination"] == "ResearchFailureQueue.Arn"
    actions = _actions(template, "ResearchWorker")
    assert {
        "bedrock:Retrieve", "bedrock:InvokeModel", "sqs:SendMessage",
        "dynamodb:TransactWriteItems", "dynamodb:PutItem", "dynamodb:UpdateItem",
        "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem",
    }.issubset(actions)
    assert "dynamodb:Scan" not in actions
    assert "lambda:InvokeFunction" not in actions

# ---------------------------------------------------------------- 段階 2'（docs/api/rag-research.md）

def _env(template, name):
    return _function(template, name)["Environment"]["Variables"]


def test_b1_rerank_runs_once_per_job_not_per_search(template):
    env = _env(template, "ResearchWorker")
    assert env["RERANK_MODEL_ARN"] == ""
    assert env["RESEARCH_RERANK_MODEL_ARN"] == "ResearchRerankModelArn"
    assert template["Parameters"]["ResearchRerankModelArn"]["Default"] == ""
    assert {"bedrock:Rerank"}.issubset(_actions(template, "ResearchWorker"))


def test_c1_sources_are_offered_only_when_configured(template):
    env = _env(template, "ResearchApiFunction")
    assert "document" in json.dumps(env["RESEARCH_SOURCES"]) and env["ADMIN_GROUP_NAME"] == "AdminGroupName"
    assert template["Parameters"]["LawRagEnabled"]["Default"] == "false"
    assert template["Parameters"]["KnowhowIndexBucket"]["Default"] == ""
    worker_env = _env(template, "ResearchWorker")
    assert worker_env["LAW_RAG_ENABLED"] == ["LawEnabled", "true", "false"]


def test_s1_s2_evidence_store_is_off_by_default_encrypted_private_and_expiring(template):
    assert template["Parameters"]["EvidenceStoreMode"]["Default"] == "off"
    assert _env(template, "ResearchWorker")["RESEARCH_EVIDENCE_STORE"] == "EvidenceStoreMode"
    bucket = template["Resources"]["ResearchEvidenceBucket"]["Properties"]
    encryption = bucket["BucketEncryption"]["ServerSideEncryptionConfiguration"][0]
    assert encryption["ServerSideEncryptionByDefault"]["SSEAlgorithm"] == "aws:kms"
    assert encryption["ServerSideEncryptionByDefault"]["KMSMasterKeyID"] == "ResearchEvidenceKey.Arn"
    # SCP が PutBucketPublicAccessBlock を拒否するので設定しない（新しいバケットの既定は全部遮断、配備後に実査）
    assert "PublicAccessBlockConfiguration" not in bucket
    rule = bucket["LifecycleConfiguration"]["Rules"][0]
    assert rule["Prefix"] == "evidence/" and rule["ExpirationInDays"] == "EvidenceRetentionDays"
    retention = template["Parameters"]["EvidenceRetentionDays"]
    assert (retention["Default"], retention["MinValue"], retention["MaxValue"]) == (7, 1, 30)
    assert template["Resources"]["ResearchEvidenceKey"]["Properties"]["EnableKeyRotation"] is True
    policy = json.dumps(template["Resources"]["ResearchEvidenceBucketPolicy"]["Properties"])
    assert "aws:SecureTransport" in policy


def test_s5_cleanup_sweeps_hourly_reads_the_stream_when_present_and_can_only_delete_evidence(template):
    cleanup = _function(template, "ResearchEvidenceCleanup")
    assert cleanup["Handler"] == "research_evidence_cleanup.lambda_handler"
    assert cleanup["Events"]["HourlySweep"]["Properties"]["Schedule"] == "rate(1 hour)"
    mapping = template["Resources"]["ResearchEvidenceCleanupStream"]
    assert mapping["Condition"] == "ChatLogsStreamEnabled"
    pattern = json.loads(mapping["Properties"]["FilterCriteria"]["Filters"][0]["Pattern"])
    assert pattern["dynamodb"]["NewImage"]["deleted"] == {"BOOL": [True]}
    assert mapping["Properties"]["FunctionResponseTypes"] == ["ReportBatchItemFailures"]
    actions = _actions(template, "ResearchEvidenceCleanup")
    assert {"s3:DeleteObject", "s3:ListBucket", "dynamodb:Query"} <= actions  # F21: researchJobId で回答の行を探す
    assert not {"s3:GetObject", "s3:PutObject", "kms:Decrypt", "dynamodb:PutItem", "dynamodb:UpdateItem"} & actions


def _named(value):
    """!Sub の文字列（読み込み後は {"Fn::Sub": "..."} か素の文字列）を取り出す。"""
    return value["Fn::Sub"] if isinstance(value, dict) else value


def test_every_resource_name_ends_with_the_stack_suffix_so_itai_and_dev_never_share_one(template):
    suffix = template["Parameters"]["StackSuffix"]
    assert suffix["Default"] == "itai" and suffix["AllowedValues"] == ["itai", "dev"]
    names = {
        "ResearchJobsTable": ("TableName", "rag-research-jobs-${StackSuffix}"),
        "ResearchFailureQueue": ("QueueName", "rag-research-failures-${StackSuffix}"),
        "ResearchEvidenceCleanupQueue": ("QueueName", "rag-research-evidence-cleanup-failures-${StackSuffix}"),
        "ResearchEvidenceCleanupRole": ("RoleName", "rag-research-evidence-cleanup-${StackSuffix}-role"),
        "ResearchEvidenceCleanup": ("FunctionName", "rag-research-evidence-cleanup-${StackSuffix}"),
        "ResearchApiRole": ("RoleName", "rag-research-api-${StackSuffix}-role"),
        "ResearchWorkerRole": ("RoleName", "rag-research-worker-${StackSuffix}-role"),
        "ResearchApi": ("Name", "rag-research-api-${StackSuffix}"),
        "ResearchApiFunction": ("FunctionName", "rag-research-api-${StackSuffix}"),
        "ResearchWorker": ("FunctionName", "rag-research-worker-${StackSuffix}"),
    }
    for resource, (key, expected) in names.items():
        assert _named(_function(template, resource)[key]) == expected, resource
    # 名前を直に書いた資源が残っていない（残ると、2 つ目のスタックの作成が名前の重複で失敗する）
    for resource, body in template["Resources"].items():
        if body["Type"] == "AWS::Lambda::EventSourceMapping":
            continue  # FunctionName は関数への参照で、名前の定義ではない
        for key in ("TableName", "QueueName", "RoleName", "FunctionName", "Name", "BucketName"):
            value = body.get("Properties", {}).get(key)
            if value is not None:
                assert "${StackSuffix}" in _named(value), f"{resource}.{key}"


def test_the_default_suffix_keeps_the_names_of_the_existing_itai_stack(template):
    """既定（itai）で配備し直しても、既存の EleKnowledge-itai-research の資源は作り直されない。"""
    existing = {
        "ResearchJobsTable": ("TableName", "rag-research-jobs-itai"),
        "ResearchFailureQueue": ("QueueName", "rag-research-failures-itai"),
        "ResearchEvidenceCleanupQueue": ("QueueName", "rag-research-evidence-cleanup-failures-itai"),
        "ResearchEvidenceCleanupRole": ("RoleName", "rag-research-evidence-cleanup-itai-role"),
        "ResearchEvidenceCleanup": ("FunctionName", "rag-research-evidence-cleanup-itai"),
        "ResearchApiRole": ("RoleName", "rag-research-api-itai-role"),
        "ResearchWorkerRole": ("RoleName", "rag-research-worker-itai-role"),
        "ResearchApi": ("Name", "rag-research-api-itai"),
        "ResearchApiFunction": ("FunctionName", "rag-research-api-itai"),
        "ResearchWorker": ("FunctionName", "rag-research-worker-itai"),
    }
    default = template["Parameters"]["StackSuffix"]["Default"]
    for resource, (key, name) in existing.items():
        assert _named(_function(template, resource)[key]).replace("${StackSuffix}", default) == name
    assert template["Parameters"]["PurposeTag"]["Default"] == "itai-rag-research-validation"
    assert template["Parameters"]["ChatLogsTableName"]["Default"] == "chatlogs-itai"


def test_rules_refuse_the_chat_table_of_the_other_environment_and_evidence_storage_in_dev(template):
    rules = template["Rules"]
    text = {name: json.dumps(rule) for name, rule in rules.items()}
    assert '"itai"' in json.dumps(rules["ItaiStackUsesItaiChatLogs"]["RuleCondition"])
    assert "chatlogs-itai" in text["ItaiStackUsesItaiChatLogs"]
    assert '"dev"' in json.dumps(rules["DevStackUsesDevChatLogs"]["RuleCondition"])
    assert "chatlogs-dev" in text["DevStackUsesDevChatLogs"]
    # 共有 dev では、根拠の断片の短期保存をオンにできない（PR #206 の条件）
    assert "EvidenceStoreMode" in text["DevStackUsesDevChatLogs"] and '"off"' in text["DevStackUsesDevChatLogs"]
    assert template["Parameters"]["ChatLogsTableName"]["AllowedValues"] == ["chatlogs-itai", "chatlogs-dev"]


def test_research_api_has_a_p1_5xx_alarm_in_its_own_stack(template):
    """AGENTS.md「API の追加と監視」: 調査 API の 5XX の P1 アラーム（monitoring-template の RAG API と同じ形）。"""
    alarm = template["Resources"]["ResearchApi5xxAlarm"]
    assert alarm["Condition"] == "ResearchEnabled"
    props = alarm["Properties"]
    assert "-P1-" in _named(props["AlarmName"]) and "${StackSuffix}" in _named(props["AlarmName"])
    assert props["Namespace"] == "AWS/ApiGateway" and props["MetricName"] == "5XXError"
    # 監視するのはこのスタックの API（ResearchApi の Name と同じ）
    assert _named(props["Dimensions"][0]["Value"]) == _named(_function(template, "ResearchApi")["Name"])
    assert props["Dimensions"][0]["Name"] == "ApiName"
    assert (props["Statistic"], props["Period"], props["Threshold"]) == ("Sum", 300, 1)
    assert props["TreatMissingData"] == "notBreaching"
    # 通知先は引数で受け、未指定でもスタックは作れる（通知なしのアラームになる）。P1 なので復旧も通知する
    assert template["Parameters"]["AlertTopicArn"]["Default"] == ""
    for key in ("AlarmActions", "OKActions"):
        assert props[key] == ["HasAlertTopic", ["AlertTopicArn"], "AWS::NoValue"]


def test_research_worker_failure_alarms_cover_on_failure_queue_and_delivery_failures(template):
    """OnFailureの新規到着とLambda宛先配信失敗を、ResearchEnabled時だけP1通知する。"""
    expected_tags = [
        {"Key": "gyoumu012Project", "Value": "CostProjectName"},
        {"Key": "gyoumu012Component", "Value": "monitoring"},
        {"Key": "gyoumu012Usage", "Value": "CostUsage"},
        {"Key": "Purpose", "Value": "PurposeTag"},
    ]
    alarms = {
        "ResearchWorkerFailureAlarm": {
            "name": "${ProjectName}-${StackSuffix}-P1-research-worker-failures",
            "namespace": "AWS/SQS",
            "metric": "NumberOfMessagesSent",
        },
        "ResearchWorkerDeliveryFailureAlarm": {
            "name": "${ProjectName}-${StackSuffix}-P1-research-worker-delivery-failures",
            "namespace": "AWS/Lambda",
            "metric": "DestinationDeliveryFailures",
            "dimension": {"Name": "FunctionName", "Value": "ResearchWorker"},
        },
    }
    for name, expected in alarms.items():
        alarm = template["Resources"][name]
        assert alarm["Type"] == "AWS::CloudWatch::Alarm"
        assert alarm["Condition"] == "ResearchEnabled"
        props = alarm["Properties"]
        assert _named(props["AlarmName"]) == expected["name"]
        assert props["Namespace"] == expected["namespace"]
        assert props["MetricName"] == expected["metric"]
        if "dimension" in expected:
            assert props["Dimensions"] == [expected["dimension"]]
        assert (props["Statistic"], props["Period"], props["EvaluationPeriods"], props["Threshold"]) == ("Sum", 300, 1, 1)
        assert props["ComparisonOperator"] == "GreaterThanOrEqualToThreshold"
        assert props["TreatMissingData"] == "notBreaching"
        assert props["Tags"] == expected_tags
        for key in ("AlarmActions", "OKActions"):
            assert props[key] == ["HasAlertTopic", ["AlertTopicArn"], "AWS::NoValue"]

    queue = template["Resources"]["ResearchFailureQueue"]["Properties"]
    assert _named(queue["QueueName"]) == "rag-research-failures-${StackSuffix}"
    assert "RedrivePolicy" not in queue
    on_failure = _function(template, "ResearchWorker")["EventInvokeConfig"]["DestinationConfig"]["OnFailure"]
    assert on_failure["Type"] == "SQS"
    destination_resource, destination_attribute = on_failure["Destination"].split(".", 1)
    assert destination_attribute == "Arn"
    queue_alarm = template["Resources"]["ResearchWorkerFailureAlarm"]["Properties"]
    assert queue_alarm["Dimensions"] == [{
        "Name": "QueueName", "Value": f"{destination_resource}.QueueName",
    }]
    delivery_alarm = template["Resources"]["ResearchWorkerDeliveryFailureAlarm"]["Properties"]
    assert delivery_alarm["Dimensions"] == [{"Name": "FunctionName", "Value": "ResearchWorker"}]
    assert template["Resources"]["ResearchWorker"]["Condition"] == "ResearchEnabled"
