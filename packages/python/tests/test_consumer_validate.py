from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest
from graphql import build_schema

from sdl_bridge.consumer.config import ValidationConfig, load_consumer_config
from sdl_bridge.consumer.documents import ExtractedDocument
from sdl_bridge.consumer.validate import (
    generated_paths,
    load_snapshot_schema,
    validate_all,
    validate_documents,
)

SDL = "type Query { product(id: ID!): Product ping: String } type Product { id: ID! name: String }"
SCHEMA = build_schema(SDL)


def doc(text, file="a.py", line=1, column=1, exact=True):
    return ExtractedDocument(
        file=Path(file),
        display_file=file,
        text=text,
        line=line,
        column=column,
        exact=exact,
    )


def run(documents, **overrides):
    validation = replace(ValidationConfig(), **overrides)
    return validate_documents(SCHEMA, documents, source_name="up", validation=validation)


def errors(diagnostics):
    return [d for d in diagnostics if d.severity == "error"]


def test_valid_operation_has_no_diagnostics():
    assert run([doc("query Q { product(id: 1) { id name } }")]) == []


def test_unknown_field_maps_to_host_position():
    [d] = run([doc("query Q {\n  nope\n}", line=10, column=5)])
    assert (d.code, d.severity, d.line, d.column) == ("INVALID_OPERATION", "error", 11, 3)
    assert d.file == "a.py" and d.source == "up"


def test_syntax_error():
    [d] = run([doc("query Q {\n  product(id: ) { id }\n}", line=4, column=7)])
    assert (d.code, d.severity) == ("SYNTAX_ERROR", "error")
    assert d.message == "Syntax Error: Unexpected ')'."
    assert (d.line, d.column) == (5, 15)


def test_fragment_from_another_document_is_unknown_fragment():
    frag = doc("fragment P on Product { id }", file="f.graphql")
    op = doc("query Q { product(id: 1) { ...P } }", file="q.py")
    diagnostics = run([frag, op])
    assert [d.code for d in errors(diagnostics)] == ["UNKNOWN_FRAGMENT"]
    [d] = errors(diagnostics)
    assert d.file == "q.py"


def test_same_fragment_defined_in_two_documents_is_fine():
    a = doc("fragment P on Product { id } query A { product(id: 1) { ...P } }", file="a.py")
    b = doc("fragment P on Product { id } query B { product(id: 2) { ...P } }", file="b.py")
    assert run([a, b]) == []


def test_fragment_defined_twice_in_one_document_is_reported():
    d = doc(
        "fragment P on Product { id } fragment P on Product { id } "
        "query A { product(id: 1) { ...P } }"
    )
    [x] = errors(run([d]))
    assert x.code == "INVALID_OPERATION"
    assert x.message == "There can be only one fragment named 'P'."
    assert (x.line, x.column) == (1, 10)


def test_fragment_on_unknown_type_reported_even_if_unused():
    diagnostics = run([doc("fragment F on Nope { id }")], no_unused_fragments="off")
    [d] = errors(diagnostics)
    assert d.code == "INVALID_OPERATION" and "Nope" in d.message


def test_transitive_fragments_are_validated():
    d = doc(
        "fragment A on Product { ...B } fragment B on Product { nope } "
        "query Q { product(id: 1) { ...A } }"
    )
    diagnostics = errors(run([d]))
    assert len(diagnostics) == 1 and "nope" in diagnostics[0].message


@pytest.mark.parametrize(
    ("policy", "expected"),
    [("warn", ["warning"]), ("off", []), ("error", ["error"])],
)
def test_unused_fragment_policy(policy, expected):
    d = doc("fragment F on Product { id } query Q { ping }")
    diagnostics = run([d], no_unused_fragments=policy)
    assert [x.severity for x in diagnostics] == expected
    if expected:
        assert diagnostics[0].code == "INVALID_OPERATION"
        assert "F" in diagnostics[0].message


def test_unused_fragment_warning_becomes_error_with_fail_on_warnings():
    d = doc("fragment F on Product { id } query Q { ping }")
    [x] = run([d], fail_on_warnings=True)
    assert x.severity == "error"


@pytest.mark.parametrize(
    ("policy", "expected"),
    [("error", ["error"]), ("warn", ["warning"]), ("off", [])],
)
def test_lone_anonymous_operation_policy(policy, expected):
    d = doc("query { ping } query B { ping }")
    diagnostics = run([d], lone_anonymous_operation=policy)
    assert [x.severity for x in diagnostics] == expected


def test_one_anonymous_operation_per_document_is_allowed():
    assert run([doc("query { ping }"), doc("query { ping }", file="b.py")]) == []


def test_require_named_operations():
    diagnostics = run([doc("query { ping }")], require_named_operations=True)
    [d] = diagnostics
    assert d.code == "INVALID_OPERATION" and d.severity == "error"
    assert d.message.startswith("Anonymous operations are not allowed because")
    assert "validation.require_named_operations" in d.message
    assert (d.line, d.column) == (1, 1)
    assert run([doc("query Q { ping }")], require_named_operations=True) == []


def test_duplicate_operation_names_across_documents():
    a = doc("query Q { ping }", file="a.py")
    b = doc("query Q { ping }", file="b.py", line=3, column=2)
    [d] = run([a, b])
    assert (d.code, d.severity, d.file, d.line) == ("DUPLICATE_OPERATION", "error", "b.py", 3)
    assert "a.py" in d.message
    [w] = run([a, b], unique_operation_names="warn")
    assert w.severity == "warning"
    assert run([a, b], unique_operation_names="off") == []


def test_load_snapshot_schema_missing_and_invalid(tmp_path):
    schema, diagnostics = load_snapshot_schema(
        tmp_path / "missing.graphql", source_name="up", config_dir=tmp_path
    )
    assert schema is None
    assert [(d.code, d.severity) for d in diagnostics] == [("SDL_MISSING", "error")]
    bad = tmp_path / "bad.graphql"
    bad.write_text("type Query {", encoding="utf-8")
    schema, diagnostics = load_snapshot_schema(bad, source_name="up", config_dir=tmp_path)
    assert schema is None
    assert [(d.code, d.file) for d in diagnostics] == [("SDL_INVALID", "bad.graphql")]


CONFIG = """
    [tool.sdl_bridge.sources.up]
    source = { type = "http", url = "http://127.0.0.1:1/", headers = { Authorization = "Bearer ${UP_TOKEN_UNSET}" } }
    documents = ["src/**/*.py", "src/**/*.graphql"]
    [tool.sdl_bridge.sources.up.outputs]
    sdl = { path = "schema/up.graphql" }
    codegen = { path = "src/gen/up.py" }
    custom = { command = "true", outputs = ["src/gen/extra.graphql"] }
"""


def test_validate_all_reports_missing_snapshot(consumer_project):
    consumer_project.write_pyproject(CONFIG)
    consumer_project.write("src/a.py", 'gql("query Q { nope }")\n')
    report = validate_all(load_consumer_config())
    assert report.exit_code == 5
    assert [d.code for d in report.sources["up"].diagnostics] == ["SDL_MISSING"]


def test_validate_all_validates_documents(consumer_project):
    consumer_project.write_pyproject(CONFIG)
    consumer_project.write("schema/up.graphql", SDL)
    consumer_project.write("src/a.py", 'gql("query Q { nope }")\n')
    report = validate_all(load_consumer_config())
    source = report.sources["up"]
    assert report.exit_code == 1 and not source.ok
    assert source.document_count == 1 and source.sdl_path == "schema/up.graphql"
    assert [(d.code, d.file, d.line) for d in source.diagnostics] == [
        ("INVALID_OPERATION", "src/a.py", 1)
    ]


def test_validate_all_excludes_generated_files(consumer_project):
    consumer_project.write_pyproject(CONFIG)
    consumer_project.write("schema/up.graphql", SDL)
    consumer_project.write("src/gen/up.py", 'gql("query Broken { nope }")\n')
    consumer_project.write("src/gen/extra.graphql", "query Broken { nope }\n")
    consumer_project.write("src/ok.py", 'gql("query Q { ping }")\n')
    config = load_consumer_config()
    paths = generated_paths(config, config.sources["up"])
    assert (consumer_project.root / "src/gen/up.py").resolve() in paths
    assert (consumer_project.root / "src/gen/extra.graphql").resolve() in paths
    assert (consumer_project.root / "schema/up.graphql").resolve() in paths
    report = validate_all(config)
    assert report.exit_code == 0
    assert report.sources["up"].document_count == 1


def test_validate_all_works_without_header_env(consumer_project, monkeypatch):
    monkeypatch.delenv("UP_TOKEN_UNSET", raising=False)
    consumer_project.write_pyproject(CONFIG)
    consumer_project.write("schema/up.graphql", SDL)
    consumer_project.write("src/ok.py", 'gql("query Q { ping }")\n')
    report = validate_all(load_consumer_config())
    assert report.ok and report.exit_code == 0


def test_validate_all_keeps_extraction_diagnostics_without_snapshot(consumer_project):
    consumer_project.write_pyproject(CONFIG)
    consumer_project.write("src/bad.py", "def (:\n")
    report = validate_all(load_consumer_config())
    codes = [d.code for d in report.sources["up"].diagnostics]
    assert codes == ["SDL_MISSING", "DOCUMENT_PARSE_ERROR"]


def test_validate_all_selects_sources(consumer_project):
    consumer_project.write_pyproject(CONFIG)
    consumer_project.write("schema/up.graphql", SDL)
    report = validate_all(load_consumer_config(), ["up"])
    assert list(report.sources) == ["up"]


def test_non_executable_definitions_are_invalid_operations():
    [d] = run([doc("type Foo { a: Int }", file="s.graphql", line=2, column=3)])
    assert (d.code, d.severity, d.file) == ("INVALID_OPERATION", "error", "s.graphql")
    assert d.message == "The 'Foo' definition is not executable."
    assert (d.line, d.column) == (2, 3)


def test_snapshot_missing_hint_names_the_source(tmp_path):
    _, [d] = load_snapshot_schema(
        tmp_path / "missing.graphql", source_name="up", config_dir=tmp_path
    )
    assert d.hint == "Run: sdl-bridge consumer sync --source up"


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_invalid_snapshot_reports_syntax_error_position(tmp_path, newline):
    bad = tmp_path / "bad.graphql"
    bad.write_bytes(newline.join(["type Query {", "  a: ", "}"]).encode())
    _, [d] = load_snapshot_schema(bad, source_name="up", config_dir=tmp_path)
    assert (d.code, d.file, d.line, d.column) == ("SDL_INVALID", "bad.graphql", 3, 1)
    assert "Expected Name" in d.message


def test_transitive_missing_fragment_is_unknown_fragment():
    d = doc("fragment A on Product { ...B }\nquery Q { product(id: 1) { ...A } }")
    [x] = run([d])
    assert (x.code, x.severity, x.line, x.column) == ("UNKNOWN_FRAGMENT", "error", 1, 25)
    assert 'Unknown fragment "B"' in x.message


def test_fragment_cycle_is_reported_once():
    d = doc(
        "fragment A on Product { ...B } fragment B on Product { ...A } "
        "query Q { product(id: 1) { ...A } }"
    )
    [x] = run([d])
    assert x.code == "INVALID_OPERATION"
    assert x.message == "Cannot spread fragment 'A' within itself via 'B'."


def test_fail_on_warnings_escalates_lone_anonymous_operation():
    d = doc("query { ping } query B { ping }")
    [x] = run([d], lone_anonymous_operation="warn", fail_on_warnings=True)
    assert x.severity == "error"
    assert x.message == "This anonymous operation must be the only defined operation."


def test_fail_on_warnings_escalates_duplicate_operation_names():
    a = doc("query Q { ping }", file="a.py")
    b = doc("query Q { ping }", file="b.py")
    [x] = run([a, b], unique_operation_names="warn", fail_on_warnings=True)
    assert (x.code, x.severity, x.file) == ("DUPLICATE_OPERATION", "error", "b.py")


def test_shared_bad_fragment_is_reported_once():
    d = doc(
        "fragment F on Product { nope } "
        "query A { product(id: 1) { ...F } } query B { product(id: 2) { ...F } }"
    )
    [x] = run([d])
    assert x.code == "INVALID_OPERATION" and "nope" in x.message
    assert (x.line, x.column) == (1, 25)


def test_fragment_used_only_by_an_unused_fragment_is_also_unused():
    d = doc("fragment A on Product { ...B } fragment B on Product { id } query Q { ping }")
    diagnostics = run([d])
    assert [(x.severity, x.message, x.column) for x in diagnostics] == [
        ("warning", 'Fragment "A" is never used.', 10),
        ("warning", 'Fragment "B" is never used.', 41),
    ]


def test_extend_type_is_not_executable():
    [d] = run([doc("extend type Product { x: Int }")])
    assert (d.code, d.severity, d.line, d.column) == ("INVALID_OPERATION", "error", 1, 1)
    assert d.message == "The 'Product' definition is not executable."


def test_type_definition_mixed_with_operation_is_reported():
    [d] = run([doc("type Foo { a: Int } query Q { ping }")])
    assert (d.code, d.severity, d.line, d.column) == ("INVALID_OPERATION", "error", 1, 1)
    assert d.message == "The 'Foo' definition is not executable."


def test_semantically_invalid_snapshot_is_sdl_invalid(tmp_path):
    bad = tmp_path / "bad.graphql"
    bad.write_text("type Query { a: Nope }", encoding="utf-8")
    schema, [d] = load_snapshot_schema(bad, source_name="up", config_dir=tmp_path)
    assert schema is None
    assert (d.code, d.severity, d.file) == ("SDL_INVALID", "error", "bad.graphql")
    assert "not a valid GraphQL schema" in d.message


def test_semantically_invalid_snapshot_does_not_drop_other_sources(consumer_project):
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.bad]
        source = { type = "http", url = "http://127.0.0.1:1/" }
        documents = ["bad/**/*.py"]
        [tool.sdl_bridge.sources.bad.outputs]
        sdl = { path = "schema/bad.graphql" }
        [tool.sdl_bridge.sources.good]
        source = { type = "http", url = "http://127.0.0.1:1/" }
        documents = ["good/**/*.py"]
        [tool.sdl_bridge.sources.good.outputs]
        sdl = { path = "schema/good.graphql" }
        """
    )
    consumer_project.write("schema/bad.graphql", "type Query { a: Nope }")
    consumer_project.write("schema/good.graphql", SDL)
    consumer_project.write("bad/a.py", 'gql("query Q { a }")\n')
    consumer_project.write("good/a.py", 'gql("query Q { nope }")\n')
    report = validate_all(load_consumer_config())
    assert [d.code for d in report.sources["bad"].diagnostics] == ["SDL_INVALID"]
    assert [d.code for d in report.sources["good"].diagnostics] == ["INVALID_OPERATION"]
