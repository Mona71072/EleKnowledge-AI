"""Research clarification persistence using Moto's DynamoDB TransactWriteItems."""

import importlib.util
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import boto3
import pytest
from botocore.exceptions import ClientError
from moto import mock_aws


ROOT = Path(__file__).resolve().parents[2]
RAG_DIR = ROOT / "lambda" / "rag" / "rag-function"
sys.path.insert(0, str(RAG_DIR))


def _load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, RAG_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


research_api = _load_module("research_api_atomic_test", "research_api.py")
research_job_store = _load_module("research_job_store_atomic_test", "research_job_store.py")


def _make_tables():
    resource = boto3.resource("dynamodb", region_name="ap-northeast-1")
    jobs = resource.create_table(
        TableName="research-jobs",
        KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}],
        AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}],
        BillingMode="PAY_PER_REQUEST",
    )
    chatlogs = resource.create_table(
        TableName="chatlogs",
        KeySchema=[
            {"AttributeName": "sessionId", "KeyType": "HASH"},
            {"AttributeName": "messageId", "KeyType": "RANGE"},
        ],
        AttributeDefinitions=[
            {"AttributeName": "sessionId", "AttributeType": "S"},
            {"AttributeName": "messageId", "AttributeType": "S"},
        ],
        BillingMode="PAY_PER_REQUEST",
    )
    return jobs, chatlogs


def test_answer_key_collision_rolls_back_request_and_question():
    with mock_aws():
        jobs, chatlogs = _make_tables()
        chatlogs.put_item(Item={"sessionId": "s1", "messageId": "m-z", "content": "existing"})
        payload = {"sessionId": "s1", "userMessageId": "m-a", "aiMessageId": "m-z",
                   "responseType": "clarify", "clarifyQuestions": ["機種は？"],
                   "content": "教えてください"}
        transaction = research_job_store.build_clarify_transaction(
            table_name=jobs.name, chatlogs_table_name=chatlogs.name,
            user_id="u1", client_request_id="r1", payload=payload, request_ttl=100,
            question={"sessionId": "s1", "messageId": "m-a", "userId": "u1", "role": "user"},
            answer={"sessionId": "s1", "messageId": "m-z", "userId": "u1", "role": "assistant"},
        )

        with pytest.raises(ClientError) as error:
            boto3.client("dynamodb", region_name="ap-northeast-1").transact_write_items(
                TransactItems=transaction
            )

        assert error.value.response["Error"]["Code"] == "TransactionCanceledException"
        assert jobs.get_item(Key={"pk": "REQ#u1#r1"}).get("Item") is None
        assert chatlogs.get_item(Key={"sessionId": "s1", "messageId": "m-a"}).get("Item") is None
        assert chatlogs.get_item(Key={"sessionId": "s1", "messageId": "m-z"})["Item"]["content"] == "existing"


class _StaleFirstRead:
    """Reproduce two requests that both read an absent id before one transaction wins."""

    def __init__(self, table):
        self.table = table
        self.name = table.name
        self.first = True
        self.reads = []

    def get_item(self, **kwargs):
        self.reads.append(kwargs)
        if self.first:
            self.first = False
            return {}
        return self.table.get_item(**kwargs)


def _event(body):
    return {
        "httpMethod": "POST", "path": "/dev/rag/research", "body": json.dumps(body),
        "requestContext": {"authorizer": {"claims": {"sub": "u1", "cognito:groups": "admin"}}},
    }


@pytest.mark.parametrize("retry_after_race", [False, True])
def test_api_saves_chronological_rows_and_replays_winning_concurrent_request(retry_after_race):
    with mock_aws(), patch.dict(os.environ, {
        "RESEARCH_MODE_ENABLED": "beta", "ENVIRONMENT": "dev",
        "RESEARCH_JOBS_TABLE": "research-jobs", "CHATLOGS_TABLE": "chatlogs",
    }, clear=False):
        jobs, chatlogs = _make_tables()
        ids = iter(["msg_z1", "msg_a1", "msg_z2", "msg_a2"])
        sessions = iter(["session-1", "session-2"])
        fake_app = SimpleNamespace(
            generate_session_id=lambda: next(sessions),
            generate_message_id=lambda: next(ids),
            owns_session=lambda *args, **kwargs: True,
            get_chat_history=lambda *args, **kwargs: [],
            needs_clarify=lambda *args, **kwargs: (True, ["機種は？"]),
            build_clarify_content=lambda questions: "教えてください",
            _fallback_session_title=lambda query: query[:50],
            chatlog_metric_keys=SimpleNamespace(
                metric_day_keys=lambda now, message_id: {
                    "metricDay": "2026-11-03", "metricDayShard": "2026-11-03#2",
                }
            ),
        )
        body = {"query": "異音がする", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"}
        client = boto3.client("dynamodb", region_name="ap-northeast-1")
        table = _StaleFirstRead(jobs) if retry_after_race else jobs
        with (
            patch.object(research_api, "_load_rag_app", return_value=fake_app),
            patch.object(research_api.boto3, "resource", wraps=boto3.resource),
        ):
            first = research_api._handle_post(_event(body), {}, "u1", jobs, client)
            replay = research_api._handle_post(_event(body), {}, "u1", table, client)

        assert first["statusCode"] == 200
        assert replay["statusCode"] == 200
        first_payload = json.loads(first["body"])
        assert json.loads(replay["body"]) == first_payload
        assert first_payload["userMessageId"] == "msg_a1"
        assert first_payload["aiMessageId"] == "msg_z1"
        if retry_after_race:
            assert table.reads[0]["ConsistentRead"] is True
            assert table.reads[1]["ConsistentRead"] is True
            assert chatlogs.query(
                KeyConditionExpression="sessionId = :session",
                ExpressionAttributeValues={":session": "session-2"},
            )["Items"] == []
        assert jobs.get_item(Key={"pk": "REQ#u1#550e8400-e29b-41d4-a716-446655440000"})["Item"]["clarify"]
        question = chatlogs.get_item(Key={"sessionId": "session-1", "messageId": "msg_a1"})["Item"]
        answer = chatlogs.get_item(Key={"sessionId": "session-1", "messageId": "msg_z1"})["Item"]
        assert question["role"] == "user" and answer["role"] == "assistant"
        assert question["timestamp"] == answer["timestamp"]
        assert question["sessionTitle"] == "異音がする"
        assert question["ttl"] == answer["ttl"]
        assert question["metricDay"] == answer["metricDay"] == "2026-11-03"
        assert answer["responseType"] == "clarify"
        assert answer["clarificationQuestionMessageId"] == question["messageId"]
        assert "clarificationQuestionMessageId" not in first_payload
        assert answer["clarifyQuestions"] == ["機種は？"]
        assert chatlogs.scan()["Count"] == 2
