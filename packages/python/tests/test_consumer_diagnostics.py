import json

from sdl_bridge.consumer.diagnostics import (
    Diagnostic,
    SourceReport,
    build_report,
    compute_exit_code,
)
from sdl_bridge.consumer.formatters import format_report


def test_exit_code_precedence_ignores_order_and_warnings():
    d = lambda code, sev="error": Diagnostic(code=code, severity=sev, message="m")
    assert compute_exit_code([]) == 0
    assert compute_exit_code([d("STALE_SOURCE"), d("TAMPERED_ARTIFACT")]) == 3
    assert compute_exit_code([d("SOURCE_UNREACHABLE"), d("INVALID_OPERATION")]) == 1
    assert compute_exit_code([d("UNKNOWN_FRAGMENT"), d("CONFIG_ERROR")]) == 5
    assert compute_exit_code([d("DYNAMIC_DOCUMENT")]) == 1
    assert compute_exit_code([d("INVALID_OPERATION", "warning")]) == 0


def test_text_format_matches_js_layout():
    report = build_report({"up": SourceReport("up", False, 1, [Diagnostic("INVALID_OPERATION", "error", "Cannot query field \"x\" on type \"Query\".", source="up", file="app/a.py", line=3, column=9)])})
    assert format_report(report, "text") == (
        "[up]\n"
        "  app/a.py:3:9  error  INVALID_OPERATION  Cannot query field \"x\" on type \"Query\".\n"
        "    hint: Fix the reported operation against the local SDL.\n"
        "\n"
        "sdl-bridge: 1 error, 0 warnings (exit code 1)\n"
    )


def test_text_format_all_passed():
    assert format_report(build_report({"up": SourceReport("up", True, 2, [])}), "text") == "sdl-bridge: all checks passed (1 source)\n"


def test_json_format_keys():
    payload = json.loads(format_report(build_report({"up": SourceReport("up", True, 2, [], sdl_path="s.graphql")}), "json"))
    assert payload == {"ok": True, "exitCode": 0, "sources": {"up": {"source": "up", "ok": True, "sdlPath": "s.graphql", "documentCount": 2, "diagnostics": []}}, "diagnostics": []}


def test_github_format_escapes():
    report = build_report({}, [Diagnostic("SYNTAX_ERROR", "error", "a\nb", file="x,y.py", line=1, column=2)])
    assert format_report(report, "github") == "::error file=x%2Cy.py,line=1,col=2::a%0Ab\n"
