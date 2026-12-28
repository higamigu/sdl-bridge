from __future__ import annotations

import pytest

from sdl_bridge.consumer.documents import (
    ExtractedDocument,
    discover_documents,
    expand_braces,
    extract_documents,
)

PY = '''\
from app.common.graphql import gql
from app import helpers

PRODUCT = gql("""
    query ProductById($id: ID!) {
        product(id: $id) { id }
    }
""")
OTHER = helpers.gql("query Ping { ping }")
JOINED = gql("query A { a }" " ")
DYNAMIC = gql(f"query {name} {{ a }}")
IGNORED = gql(build())  # sdl-bridge-ignore
ESCAPED = gql("query E {\\n  e\\n}")
NOT_MARKED = execute("query Nope { x }")
'''


def _extract(tmp_path, files, **kw):
    kw.setdefault("call_names", ["gql", "graphql"])
    kw.setdefault("fail_on_warnings", False)
    return extract_documents(tmp_path, files, source_name="up", **kw)


def test_extracts_literal_calls_with_positions(tmp_path):
    f = tmp_path / "app" / "client.py"
    f.parent.mkdir()
    f.write_text(PY)
    result = _extract(tmp_path, [f])
    texts = [d.text.strip().split()[1] for d in result.documents]
    assert texts == ["ProductById($id:", "Ping", "A", "E"]
    product = result.documents[0]
    assert (product.line, product.column, product.exact) == (4, 18, True)
    assert product.map_location(3, 9) == (6, 9)
    assert product.map_location(1, 5) == (4, 22)
    assert result.documents[1].exact is True
    assert result.documents[2].exact is False
    assert result.documents[3].exact is False
    [warning] = result.diagnostics
    assert (warning.code, warning.severity, warning.line, warning.file) == (
        "DYNAMIC_DOCUMENT",
        "warning",
        11,
        "app/client.py",
    )
    assert warning.source == "up"
    assert result.files == [f]


def test_inexact_map_location_returns_start(tmp_path):
    doc = ExtractedDocument(tmp_path / "a.py", "a.py", "x", 3, 7, False)
    assert doc.map_location(5, 2) == (3, 7)


def test_dynamic_is_error_with_fail_on_warnings(tmp_path):
    f = tmp_path / "c.py"
    f.write_text("X = gql(build())\nY = gql(name)\nZ = gql(b'x')\n")
    result = _extract(tmp_path, [f], fail_on_warnings=True)
    assert result.documents == []
    assert [(d.code, d.severity, d.line) for d in result.diagnostics] == [
        ("DYNAMIC_DOCUMENT", "error", 1),
        ("DYNAMIC_DOCUMENT", "error", 2),
        ("DYNAMIC_DOCUMENT", "error", 3),
    ]


def test_ignore_marker_on_line_above(tmp_path):
    f = tmp_path / "c.py"
    f.write_text("# sdl-bridge-ignore\nX = gql(build())\nY = gql(build())\n")
    result = _extract(tmp_path, [f])
    assert [d.line for d in result.diagnostics] == [3]


def test_graphql_files_are_single_documents(tmp_path):
    f = tmp_path / "q.gql"
    f.write_text("query G { g }\n")
    result = _extract(tmp_path, [f])
    [doc] = result.documents
    assert (doc.line, doc.column, doc.exact) == (1, 1, True)
    assert doc.text == "query G { g }\n"
    assert doc.display_file == "q.gql"
    assert result.diagnostics == []


def test_python_syntax_error_reported_and_others_continue(tmp_path):
    bad = tmp_path / "bad.py"
    bad.write_text("def broken(:\n")
    good = tmp_path / "good.graphql"
    good.write_text("query G { g }")
    result = _extract(tmp_path, [bad, good], call_names=["gql"])
    [diag] = result.diagnostics
    assert (diag.code, diag.severity, diag.file, diag.line) == (
        "DOCUMENT_PARSE_ERROR",
        "error",
        "bad.py",
        1,
    )
    assert diag.source == "up"
    assert [d.display_file for d in result.documents] == ["good.graphql"]
    assert result.files == [bad, good]


def test_non_utf8_file_is_parse_error(tmp_path):
    f = tmp_path / "bad.graphql"
    f.write_bytes(b"query \xff { a }")
    py = tmp_path / "bad.py"
    py.write_bytes(b"X = '\xff'\n")
    result = _extract(tmp_path, [f, py])
    assert result.documents == []
    assert [(d.code, d.severity, d.file) for d in result.diagnostics] == [
        ("DOCUMENT_PARSE_ERROR", "error", "bad.graphql"),
        ("DOCUMENT_PARSE_ERROR", "error", "bad.py"),
    ]
    assert result.files == [f, py]


def test_prefixes_unicode_columns_and_raw_strings(tmp_path):
    f = tmp_path / "u.py"
    f.write_text('é = 1; X = gql(r"query R { r }")\nY = gql(u"query U { u }")\n', encoding="utf-8")
    result = _extract(tmp_path, [f])
    r, u = result.documents
    assert (r.line, r.column, r.exact) == (1, 18, True)
    assert (u.line, u.column, u.exact) == (2, 11, True)


def test_file_without_documents_still_listed(tmp_path):
    f = tmp_path / "plain.py"
    f.write_text("x = 1\n")
    result = _extract(tmp_path, [f])
    assert result.documents == [] and result.files == [f]


def test_expand_braces_nested():
    assert expand_braces("a/{b,c/{d,e}}.py") == ["a/b.py", "a/c/d.py", "a/c/e.py"]
    assert expand_braces("plain.py") == ["plain.py"]


def test_discover_respects_ignores_and_dedupes(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / ".venv").mkdir()
    (tmp_path / "src" / "node_modules").mkdir()
    a = tmp_path / "src" / "a.py"
    b = tmp_path / "src" / "b.graphql"
    types = tmp_path / "src" / "types.py"
    for p in (a, b, types, tmp_path / ".venv" / "x.py", tmp_path / "src" / "node_modules" / "n.py"):
        p.write_text("")
    (tmp_path / "src" / "dir.py").mkdir()
    found = discover_documents(
        tmp_path,
        ["src/**/*.py", "src/*.{py,graphql}", ".venv/**/*.py"],
        ignore={types},
    )
    assert found == [a, b]


def test_non_graphql_non_python_files_are_ignored(tmp_path):
    files = []
    for name, text in (("a.json", "{}"), ("b.md", "# hi"), ("c.GRAPHQL", "query C { c }")):
        f = tmp_path / name
        f.write_text(text)
        files.append(f)
    result = _extract(tmp_path, files)
    assert result.diagnostics == []
    assert [d.display_file for d in result.documents] == ["c.GRAPHQL"]


def test_python_file_with_bom_is_extracted(tmp_path):
    f = tmp_path / "bom.py"
    f.write_bytes(b"\xef\xbb\xbf" + b'X = gql("query B { b }")\n')
    result = _extract(tmp_path, [f])
    assert result.diagnostics == []
    [doc] = result.documents
    assert doc.text == "query B { b }"


def test_crlf_python_reports_same_positions_as_lf(tmp_path):
    source = 'X = gql("""\n    query A {\n        a\n    }\n""")\nY = gql("q")\n'
    lf = tmp_path / "lf.py"
    crlf = tmp_path / "crlf.py"
    lf.write_bytes(source.encode())
    crlf.write_bytes(source.replace("\n", "\r\n").encode())
    a = _extract(tmp_path, [lf]).documents
    b = _extract(tmp_path, [crlf]).documents
    assert [(d.line, d.column, d.exact) for d in a] == [(d.line, d.column, d.exact) for d in b]
    assert a[0].exact and b[0].exact
    assert b[0].map_location(3, 9) == a[0].map_location(3, 9)


def test_unreadable_file_message_does_not_claim_utf8(tmp_path):
    directory = tmp_path / "dir.graphql"
    directory.mkdir()
    bad = tmp_path / "bad.graphql"
    bad.write_bytes(b"query \xff { a }")
    result = _extract(tmp_path, [directory, bad])
    unreadable, undecodable = result.diagnostics
    assert unreadable.code == "DOCUMENT_PARSE_ERROR" and unreadable.file == "dir.graphql"
    assert unreadable.message.startswith("Cannot read dir.graphql:")
    assert "UTF-8" not in unreadable.message
    assert undecodable.message.startswith("Cannot read bad.graphql as UTF-8:")


def test_discover_exclusion_is_lexical_for_symlinked_dirs(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    elsewhere = tmp_path / "node_modules" / "shared"
    elsewhere.mkdir(parents=True)
    (elsewhere / "q.graphql").write_text("query Q { a }")
    (elsewhere / "types.py").write_text("")
    try:
        (project / "docs").symlink_to(elsewhere, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks are not supported here")
    # The real directory sits under a node_modules segment outside the project,
    # but lexically the files live at project/docs: they must not be excluded.
    found = discover_documents(project, ["docs/*"], ignore={project / "docs" / "types.py"})
    assert found == [project / "docs" / "q.graphql"]
    # An exclusion spelled through the link hits the same lexical path.
    found = discover_documents(project, ["docs/*"], ignore={project / "docs" / "q.graphql"})
    assert found == [project / "docs" / "types.py"]


def test_dynamic_document_column_follows_the_argument(tmp_path):
    f = tmp_path / "d.py"
    f.write_text('é = 1; X = gql(build())\nY = helpers.gql(  name)\n', encoding="utf-8")
    result = _extract(tmp_path, [f])
    assert [(d.code, d.line, d.column) for d in result.diagnostics] == [
        ("DYNAMIC_DOCUMENT", 1, 16),
        ("DYNAMIC_DOCUMENT", 2, 19),
    ]


def test_raw_triple_quoted_string_is_exact(tmp_path):
    f = tmp_path / "r.py"
    f.write_text('X = gql(r"""\n    query R {\n        r\n    }\n""")\n')
    [doc] = _extract(tmp_path, [f]).documents
    assert doc.exact is True
    assert doc.text == "\n    query R {\n        r\n    }\n"
    assert (doc.line, doc.column) == (1, 13)
    assert doc.map_location(3, 9) == (3, 9)


def test_multiline_implicit_concatenation_is_inexact(tmp_path):
    f = tmp_path / "c.py"
    f.write_text('X = gql(\n    "query A {"\n    " a "\n    "}"\n)\n')
    [doc] = _extract(tmp_path, [f]).documents
    assert doc.text == "query A { a }"
    assert doc.exact is False
    assert (doc.line, doc.column) == (2, 6)
    assert doc.map_location(1, 9) == (2, 6)


def test_keyword_arguments_are_extracted(tmp_path):
    f = tmp_path / "c.py"
    f.write_text(
        'A = gql(query="query A { a }")\n'
        'B = gql(request_string="query B { b }")\n'
        'C = graphql(schema=schema, source="query C { c }")\n'
        'D = gql(operation_name="D", query="query D { d }")\n'
        'E = gql(text="query E { e }")\n'
    )
    result = _extract(tmp_path, [f])
    assert [d.text for d in result.documents] == [
        f"query {name} {{ {name.lower()} }}" for name in "ABCDE"
    ]
    assert (result.documents[0].line, result.documents[0].column) == (1, 16)
    assert result.diagnostics == []


def test_dynamic_keyword_arguments_are_reported(tmp_path):
    f = tmp_path / "c.py"
    f.write_text('A = gql(query=build())\nB = gql(**options)\nC = gql()\n')
    result = _extract(tmp_path, [f])
    assert result.documents == []
    assert [(d.code, d.line, d.column) for d in result.diagnostics] == [
        ("DYNAMIC_DOCUMENT", 1, 15),
        ("DYNAMIC_DOCUMENT", 2, 11),
    ]


def test_ignore_marker_next_to_the_argument_of_a_multiline_call(tmp_path):
    f = tmp_path / "c.py"
    f.write_text(
        "A = gql(\n    build()  # sdl-bridge-ignore\n)\n"
        "B = gql(\n\n    # sdl-bridge-ignore\n    build()\n)\n"
        "C = gql(\n    build()\n)\n"
    )
    result = _extract(tmp_path, [f])
    assert [d.line for d in result.diagnostics] == [10]
