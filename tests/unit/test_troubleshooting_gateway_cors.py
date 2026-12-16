"""Troubleshooting API の認証エラーをブラウザーから読めることを確認する。"""

import pytest

from test_iam_function_permissions import _template


def test_troubleshooting_gateway_auth_errors_use_existing_cors():
    api = _template("phase3-template.yaml")["Resources"]["TroubleshootingApi"]["Properties"]
    for response_type, status, message in (
        ("UNAUTHORIZED", 401, "Authentication required"),
        ("ACCESS_DENIED", 403, "Access denied"),
    ):
        response = api["GatewayResponses"][response_type]
        assert response["StatusCode"] == status
        assert response["ResponseTemplates"]["application/json"] == f'{{"error": "{message}"}}'
        headers = response["ResponseParameters"]["Headers"]
        assert headers["Access-Control-Allow-Origin"] == api["Cors"]["AllowOrigin"]
        assert headers["Access-Control-Allow-Headers"] == api["Cors"]["AllowHeaders"]

    assert api["Auth"]["DefaultAuthorizer"] == "CognitoAuthorizer"
    assert api["Auth"]["ResourcePolicy"]["IpRangeWhitelist"] == "AllowedIPList"


def test_troubleshooting_preflight_has_no_cognito_authorizer():
    # ブラウザーはプリフライト（OPTIONS）にトークンを付けない。認証が付くと 401 で本リクエストが送られない
    api = _template("phase3-template.yaml")["Resources"]["TroubleshootingApi"]["Properties"]
    assert api["Auth"]["AddDefaultAuthorizerToCorsPreflight"] is False


def test_troubleshooting_preflight_security_after_sam_transform(monkeypatch):
    """SAM の変換後も、OPTIONS にだけ認証が付かず、本リクエストには付くことを確かめる。"""
    pytest.importorskip("samtranslator")
    from samtranslator.translator.transform import transform

    class _NoManagedPolicies:
        def load(self):
            return {}

    monkeypatch.setenv("AWS_DEFAULT_REGION", "ap-northeast-1")
    template = _template("phase3-template.yaml")
    for resource in template["Resources"].values():
        if resource["Type"] == "AWS::Serverless::Function":
            # 変換に要るのは形だけ。ローカルのフォルダを S3 の仮の場所に置き換える（AWS は呼ばない）
            resource["Properties"]["CodeUri"] = "s3://example-bucket/code.zip"

    body = transform(template, {}, _NoManagedPolicies())["Resources"]["TroubleshootingApi"]["Properties"]["Body"]
    for path, method in (
        ("/troubleshooting/analyze", "post"),
        ("/troubleshooting/history", "get"),
    ):
        assert "security" not in body["paths"][path]["options"]
        assert body["paths"][path][method]["security"] == [{"CognitoAuthorizer": []}]
