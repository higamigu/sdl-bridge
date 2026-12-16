import json

from sdl_bridge.consumer.diagnostics import (
    display_path,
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


def test_display_path_inside_outside_and_equal(tmp_path):
    cfg = tmp_path / "proj"
    (cfg / "app").mkdir(parents=True)
    assert display_path(cfg, cfg / "app" / "a.py") == "app/a.py"
    assert display_path(cfg, cfg) == cfg.absolute().as_posix()
    outside = tmp_path / "other" / "b.py"
    assert display_path(cfg, outside) == "../other/b.py"
    # sibling sharing a name prefix is outside
    sibling = tmp_path / "proj2" / "c.py"
    assert display_path(cfg, sibling) == "../proj2/c.py"
    assert display_path(cfg, cfg / "app" / ".." / ".." / "x.graphql") == "../x.graphql"


def test_github_format_warning_and_no_file():
    report = build_report(
        {},
        [
            Diagnostic("CONFIG_ERROR", "error", "100% bad"),
            Diagnostic("DYNAMIC_DOCUMENT", "warning", "w", file="a.py"),
        ],
    )
    assert format_report(report, "github") == (
        "::error::100%25 bad\n"
        "::warning file=a.py::w\n"
    )
    assert format_report(build_report({}), "github") == ""


def test_text_global_group_custom_hint_and_warnings_only_summary():
    report = build_report(
        {},
        [
            Diagnostic("DYNAMIC_DOCUMENT", "warning", "dyn", hint="custom hint"),
            Diagnostic("UNMAPPED_SCALAR", "warning", "scalar", source="up", file="a.py"),
        ],
    )
    assert format_report(report, "text") == (
        "[(global)]\n"
        "  <unknown>  warning  DYNAMIC_DOCUMENT  dyn\n"
        "    hint: custom hint\n"
        "[up]\n"
        "  a.py  warning  UNMAPPED_SCALAR  scalar\n"
        "\n"
        "sdl-bridge: 0 errors, 2 warnings (exit code 0)\n"
    )


def test_build_report_merges_extra_and_recomputes_ok():
    extra = Diagnostic("CONFIG_ERROR", "error", "cfg")
    err = Diagnostic("STALE_SOURCE", "error", "stale", source="a")
    warn = Diagnostic("DYNAMIC_DOCUMENT", "warning", "w", source="b")
    a = SourceReport("a", True, 1, [err])
    b = SourceReport("b", False, 1, [warn])
    report = build_report({"a": a, "b": b}, [extra])
    assert report.diagnostics == [extra, err, warn]
    assert (report.sources["a"].ok, report.sources["b"].ok) == (False, True)
    assert report.exit_code == 5 and report.ok is False
    only_warn = build_report({"b": b})
    assert only_warn.ok is True and only_warn.exit_code == 0


def test_build_report_does_not_mutate_inputs():
    failing = SourceReport("up", True, 1, [Diagnostic("INVALID_OPERATION", "error", "m", source="up")])
    sources = {"up": failing}
    report = build_report(sources)
    assert report.sources["up"].ok is False
    assert failing.ok is True
    assert report.sources["up"] is not failing
    assert sources == {"up": failing} and sources["up"].ok is True
    report.sources["up"].diagnostics.clear()
    assert len(failing.diagnostics) == 1


def test_json_and_text_keep_non_ascii_raw():
    d = Diagnostic("SYNTAX_ERROR", "error", "Grüße", source="up", file="app/日本.py", line=1, column=1)
    report = build_report({"up": SourceReport("up", False, 1, [d])})
    out = format_report(report, "json")
    assert "app/日本.py" in out and "Grüße" in out and "\\u" not in out
    assert json.loads(out)["diagnostics"][0]["file"] == "app/日本.py"
    assert "app/日本.py:1:1" in format_report(report, "text")
