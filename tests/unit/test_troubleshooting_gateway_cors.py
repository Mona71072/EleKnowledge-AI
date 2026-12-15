"""Troubleshooting API の認証エラーをブラウザーから読めることを確認する。"""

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
