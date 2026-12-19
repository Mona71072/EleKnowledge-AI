"""DB Search の Bedrock action 応答を AWS 接続なしで検証する。"""
import importlib.util
from pathlib import Path
from unittest.mock import Mock

import boto3
import pytest


@pytest.fixture
def db_search(monkeypatch):
    resource = Mock()
    table = resource.Table.return_value
    monkeypatch.setattr(boto3, "resource", Mock(return_value=resource))
    path = Path(__file__).resolve().parents[2] / "lambda/troubleshooting/db-search/app.py"
    spec = importlib.util.spec_from_file_location("troubleshooting_db_search", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, table


def action_event(number=None):
    parameters = [] if number is None else [{"name": "constructionNumber", "value": number}]
    return {
        "actionGroup": "SiteInfo",
        "apiPath": "/site-info",
        "httpMethod": "POST",
        "parameters": parameters,
    }


def request_body_event(number):
    # 実際の POST /site-info（apiSchema）は、工事番号を requestBody の properties に入れて呼ぶ
    return {
        "actionGroup": "SiteInfo",
        "apiPath": "/site-info",
        "httpMethod": "POST",
        "parameters": [],
        "requestBody": {
            "content": {
                "application/json": {
                    "properties": [{"name": "constructionNumber", "type": "string", "value": number}],
                },
            },
        },
    }


def assert_action_response(result, status, body):
    assert result == {
        "messageVersion": "1.0",
        "response": {
            "actionGroup": "SiteInfo",
            "apiPath": "/site-info",
            "httpMethod": "POST",
            "httpStatusCode": status,
            "responseBody": {"TEXT": {"body": body}},
        },
    }


def test_missing_site_is_distinct_from_database_failure(db_search):
    module, table = db_search
    table.get_item.return_value = {}

    result = module.lambda_handler(action_event("AB123456"), None)

    assert_action_response(result, 400, "エラー: 該当工事番号の現場情報が見つかりません")
    table.get_item.assert_called_once_with(Key={"constructionNumber": "AB123456"})


def test_request_body_missing_site_is_distinct_from_database_failure(db_search):
    module, table = db_search
    table.get_item.return_value = {}

    result = module.lambda_handler(request_body_event("AB123456"), None)

    assert_action_response(result, 400, "エラー: 該当工事番号の現場情報が見つかりません")
    table.get_item.assert_called_once_with(Key={"constructionNumber": "AB123456"})


def test_request_body_existing_site_returns_formatted_information(db_search):
    module, table = db_search
    table.get_item.return_value = {"Item": {"constructionNumber": "AB123456", "sitesName": "検証現場"}}

    result = module.lambda_handler(request_body_event("AB123456"), None)

    assert_action_response(
        result,
        200,
        "工事番号: AB123456\n現場名: 検証現場\n現場番号: 不明\n\n設置機器情報:\n  機種: 不明\n  制御システム: 不明",
    )
    table.get_item.assert_called_once_with(Key={"constructionNumber": "AB123456"})


def test_database_failure_returns_fixed_message(db_search):
    module, table = db_search
    table.get_item.side_effect = RuntimeError("synthetic database detail")

    result = module.lambda_handler(action_event("AB123456"), None)

    assert_action_response(result, 400, "エラー: データベース接続に失敗しました")


def test_missing_number_does_not_query_database(db_search):
    module, table = db_search

    result = module.lambda_handler(action_event(), None)

    assert_action_response(result, 400, "エラー: constructionNumber パラメータが不足しています")
    table.get_item.assert_not_called()


def test_existing_site_still_returns_formatted_information(db_search):
    module, table = db_search
    table.get_item.return_value = {"Item": {"constructionNumber": "AB123456", "sitesName": "検証現場"}}

    result = module.lambda_handler(action_event("AB123456"), None)

    assert_action_response(
        result,
        200,
        "工事番号: AB123456\n現場名: 検証現場\n現場番号: 不明\n\n設置機器情報:\n  機種: 不明\n  制御システム: 不明",
    )
