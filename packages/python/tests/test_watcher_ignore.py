"""Which file changes make the producer reload the schema."""

from __future__ import annotations

from pathlib import Path

import pytest

from sdl_bridge.config import load_project_config
from sdl_bridge.watcher import SchemaWatcher


def watched(root: Path, table: str = ""):
    """A function that tells whether a change to a path triggers a reload."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "pyproject.toml").write_text(
        f'[tool.sdl_bridge]\ntarget = "app:schema"\n{table}', encoding="utf-8"
    )
    watcher = SchemaWatcher(load_project_config(start=root), watch=False)
    return lambda path: watcher._watch_filter(None, str(root / path))


@pytest.mark.parametrize("parent", ["tests", ".venv", ".git", "__pycache__"])
def test_directories_above_the_project_are_not_ignored(tmp_path, parent):
    reloads = watched(tmp_path.resolve() / parent / "project")
    assert reloads("app/schema.py")
    assert not reloads("tests/test_app.py")
    assert not reloads("app/tests/test_app.py")
    assert not reloads(".venv/lib/x.py")
    assert not reloads("app/schema.txt")


def test_globs_are_relative_to_the_project_not_the_current_directory(tmp_path, monkeypatch):
    root = tmp_path.resolve() / "project"
    reloads = watched(root, f'ignore_globs = ["app/gen/*", "/top/*", "{root.as_posix()}/abs/*"]')
    (root / "app").mkdir()
    monkeypatch.chdir(root / "app")
    assert reloads("app/schema.py")
    assert not reloads("app/gen/x.py")
    assert not reloads("top/x.py")
    assert not reloads("abs/x.py")


def test_watch_paths_outside_the_project_use_their_own_directory(tmp_path):
    root = tmp_path.resolve() / "tests" / "project"
    shared = root.parent / "shared"
    shared.mkdir(parents=True)
    reloads = watched(root, 'watch_paths = [".", "../shared"]')
    assert reloads(shared / "types.py")
    assert not reloads(shared / "tests/test_types.py")


def test_project_behind_a_symlink(tmp_path):
    real = tmp_path.resolve() / "tests" / "project"
    real.mkdir(parents=True)
    link = tmp_path.resolve() / "link"
    link.symlink_to(real, target_is_directory=True)
    reloads = watched(link)
    for base in (link, real):
        assert reloads(base / "app/schema.py")
        assert not reloads(base / "app/tests/test_app.py")


def test_without_a_config_globs_are_relative_to_the_current_directory(tmp_path, monkeypatch):
    root = tmp_path.resolve() / "tests" / "backend"
    root.mkdir(parents=True)
    # Belongs to the repository above and does not configure sdl-bridge.
    (tmp_path / "pyproject.toml").write_text("[project]\nname = 'repo'\n", encoding="utf-8")
    monkeypatch.chdir(root)
    watcher = SchemaWatcher(load_project_config(), target="app:schema", watch=False)
    assert not watcher._is_ignored(str(root / "app/schema.py"))
    assert watcher._is_ignored(str(root / "tests/test_app.py"))
