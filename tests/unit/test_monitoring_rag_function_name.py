"""監視対象の RAG 関数名は Environment に合わせる。"""

from test_iam_function_permissions import _template


def _walk(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from _walk(child)
    elif isinstance(value, list):
        yield value
        for child in value:
            yield from _walk(child)


def _resolve_name(expression, environment, override=""):
    condition = override != ""
    if_expression = expression
    assert if_expression[0] == "HasRagFunctionName"
    branch = if_expression[1] if condition else if_expression[2]
    if branch == "RagFunctionName":
        return override
    return branch.replace("${RagFunctionName}", override).replace("${Environment}", environment)


def test_rag_function_name_defaults_to_environment_and_keeps_custom_override():
    template = _template("monitoring-template.yaml")
    parameter = template["Parameters"]["RagFunctionName"]
    assert parameter["Default"] == ""
    assert template["Conditions"]["HasRagFunctionName"] == [["RagFunctionName", ""]]

    resources = template["Resources"]
    rag_error_log_group = [
        "HasRagFunctionName",
        "/aws/lambda/${RagFunctionName}",
        "/aws/lambda/rag-${Environment}",
    ]
    expressions = [
        resources["RagThrottlesAlarm"]["Properties"]["Dimensions"][0]["Value"],
        *(resources[name]["Properties"]["LogGroupName"] for name in (
            "RagRequestLatencyFilter", "RagErrorLinesFilter", "KbZeroHitFilter")),
        resources["QueryRagRequestLatency"]["Properties"]["LogGroupNames"][0],
        resources["QueryRagSlowRequests"]["Properties"]["LogGroupNames"][0],
        resources["QueryRequestById"]["Properties"]["LogGroupNames"][-1],
        rag_error_log_group,
        rag_error_log_group,
    ]
    guarded = [node for node in _walk(resources)
               if isinstance(node, list) and node and node[0] == "HasRagFunctionName"]
    assert len(guarded) == len(expressions) == 9
    assert sorted(map(repr, guarded)) == sorted(map(repr, expressions))
    for expression in expressions:
        assert expression[0] == "HasRagFunctionName"
        prefix = "/aws/lambda/" if expression[2].startswith("/aws/lambda/") else ""
        assert _resolve_name(expression, "dev") == f"{prefix}rag-dev"
        assert _resolve_name(expression, "prd") == f"{prefix}rag-prd"
        assert _resolve_name(expression, "prd", "rag-prd-blue") == f"{prefix}rag-prd-blue"
