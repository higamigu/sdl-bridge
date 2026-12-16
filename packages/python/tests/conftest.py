"""Shared pytest fixtures for the sdl-bridge Python package."""

from __future__ import annotations

import textwrap
import uuid
from pathlib import Path

import pytest


class Project:
    """Temporary importable project used by worker/CLI/helper tests."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def write_module(
        self,
        source: str,
        *,
        name: str | None = None,
        attribute: str = "schema",
        filename: str = "schema.py",
    ) -> str:
        module_name = name or f"app_{uuid.uuid4().hex[:10]}"
        package = self.root / module_name
        package.mkdir(parents=True, exist_ok=True)
        (package / "__init__.py").write_text("", encoding="utf-8")
        (package / filename).write_text(textwrap.dedent(source), encoding="utf-8")
        return f"{module_name}.{filename.removesuffix('.py')}:{attribute}"

    def write_pyproject(self, contents: str) -> Path:
        path = self.root / "pyproject.toml"
        path.write_text(textwrap.dedent(contents), encoding="utf-8")
        return path


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Project:
    monkeypatch.chdir(tmp_path)
    monkeypatch.syspath_prepend(str(tmp_path))
    return Project(tmp_path)


class ConsumerProject:
    """Temporary directory holding a consumer ``pyproject.toml`` and sources."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def write_pyproject(self, contents: str) -> Path:
        path = self.root / "pyproject.toml"
        path.write_text(textwrap.dedent(contents), encoding="utf-8")
        return path

    def write(self, relpath: str, text: str) -> Path:
        path = self.root / relpath
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(text), encoding="utf-8")
        return path


@pytest.fixture
def consumer_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> ConsumerProject:
    monkeypatch.chdir(tmp_path)
    return ConsumerProject(tmp_path)
