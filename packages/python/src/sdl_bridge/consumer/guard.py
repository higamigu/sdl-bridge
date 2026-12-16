"""``check``: offline validation plus tamper, stale-source and stale-artifact guards."""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence

from ..errors import CodegenError, ConfigError, LockfileError
from .config import ConsumerConfig, SourceConfig, StalePolicy
from .diagnostics import Diagnostic, Report, SourceReport, build_report, display_path
from .documents import discover_documents
from .lockfile import LockEntry, hash_artifact, read_lockfile
from .sources import Probe, probe_source
from .sync import compute_inputs_hash, render_artifacts
from .validate import generated_paths, validate_source


def _sync_hint(name: str) -> str:
    return f"Run: sdl-bridge consumer sync --source {name}"


def _tamper_diagnostics(
    config: ConsumerConfig, name: str, entry: LockEntry | None
) -> list[Diagnostic]:
    if entry is None:
        return []
    out: list[Diagnostic] = []
    for shown, expected in entry.artifacts.items():
        path = config.config_dir / shown
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            out.append(
                Diagnostic(
                    "MISSING_ARTIFACT",
                    "error",
                    f"Artifact {shown} recorded in the lockfile is missing.",
                    source=name,
                    file=shown,
                    hint=_sync_hint(name),
                )
            )
            continue
        if hash_artifact(data) != expected:
            out.append(
                Diagnostic(
                    "TAMPERED_ARTIFACT",
                    "error",
                    f"Artifact {shown} does not match the hash recorded in the lockfile.",
                    source=name,
                    file=shown,
                    hint=_sync_hint(name),
                )
            )
    return out


def _artifact_diagnostics(
    config: ConsumerConfig, source: SourceConfig, entry: LockEntry | None
) -> list[Diagnostic]:
    name = source.name
    if entry is None:
        return [
            Diagnostic(
                "STALE_ARTIFACT",
                "error",
                f"Source {name} has no lockfile entry; run sync.",
                source=name,
                hint=_sync_hint(name),
            )
        ]
    snapshot = source.snapshot_path(config.config_dir)
    try:
        sdl = snapshot.read_bytes()
    except OSError:
        return []  # SDL_MISSING is already reported by validation
    try:
        rendered = render_artifacts(config, source, sdl)
    except CodegenError:
        return []  # invalid documents are already reported by validation
    out: list[Diagnostic] = []
    documents = discover_documents(
        config.config_dir, source.documents, generated_paths(config, source)
    )
    inputs_hash = compute_inputs_hash(config, source, entry.sdl_hash, documents)
    if entry.inputs_hash is not None and inputs_hash != entry.inputs_hash:
        out.append(
            Diagnostic(
                "STALE_ARTIFACT",
                "error",
                f"Inputs of source {name} changed since the last sync.",
                source=name,
                hint=_sync_hint(name),
            )
        )
    for path, data in rendered.items():
        shown = display_path(config.config_dir, path)
        try:
            on_disk = path.read_bytes()
        except OSError:
            on_disk = None
        if on_disk is None or hash_artifact(on_disk) != hash_artifact(data):
            out.append(
                Diagnostic(
                    "STALE_ARTIFACT",
                    "error",
                    f"Generated file {shown} is out of date.",
                    source=name,
                    file=shown,
                    hint=_sync_hint(name),
                )
            )
    return out


def _stale_diagnostics(
    name: str, policy: StalePolicy, probe: Probe, expected: str | None
) -> list[Diagnostic]:
    out: list[Diagnostic] = []
    severity = "error" if policy in ("strict", "if-reachable") else "warning"
    strict_severity = "error" if policy == "strict" else "warning"
    hint = _sync_hint(name)
    reported_stale = False

    health = probe.health
    if health is not None:
        if health.status in ("error", "initializing"):
            if health.status == "error":
                message = f'Source {name} reports a schema extraction error (v1 health status "error").'
            else:
                message = f'Source {name} is not ready (v1 health status "initializing").'
            out.append(
                Diagnostic(
                    "SOURCE_HEALTH_ERROR",
                    strict_severity,
                    message,
                    source=name,
                    hint=(
                        "Fix the backend schema extraction error before running CI."
                        if policy == "strict"
                        else "The live endpoint is serving a last-known-good schema."
                    ),
                )
            )
        if (
            health.status == "ready"
            and health.hash is not None
            and expected is not None
            and health.hash != expected
        ):
            out.append(
                Diagnostic(
                    "STALE_SOURCE",
                    severity,
                    f"Source {name} health hash {health.hash[:12]} "
                    f"does not match lockfile {expected[:12]}.",
                    source=name,
                    hint=hint,
                )
            )
            reported_stale = True

    if not probe.reachable:
        reason = probe.error or "unknown error"
        if policy == "strict":
            out.append(
                Diagnostic(
                    "SOURCE_UNREACHABLE",
                    "error",
                    f'Source {name} is unreachable under stale_policy "strict": {reason}',
                    source=name,
                    hint="Ensure the source endpoint is available or change stale_policy.",
                )
            )
        elif policy == "warn":
            out.append(
                Diagnostic(
                    "SOURCE_UNREACHABLE",
                    "warning",
                    f"Source {name} is unreachable: {reason}",
                    source=name,
                )
            )
        return out

    if probe.error is not None:
        out.append(
            Diagnostic(
                "SOURCE_UNREACHABLE",
                strict_severity,
                f"Source {name} could not provide its SDL: {probe.error}",
                source=name,
            )
        )

    if not reported_stale and probe.hash is not None and expected is not None and probe.hash != expected:
        out.append(
            Diagnostic(
                "STALE_SOURCE",
                severity,
                f"Source {name} hash {probe.hash[:12]} does not match "
                f"lockfile {expected[:12]}.",
                source=name,
                hint=hint,
            )
        )
    elif expected is None:
        out.append(
            Diagnostic(
                "STALE_SOURCE",
                strict_severity,
                f"Source {name} has no lockfile entry to compare against.",
                source=name,
                hint=hint,
            )
        )
    return out


def _stale_check(
    config: ConsumerConfig,
    source: SourceConfig,
    entry: LockEntry | None,
    policy: StalePolicy,
    ci: bool,
    environ: Mapping[str, str],
) -> list[Diagnostic]:
    expected = entry.sdl_hash if entry is not None else None
    try:
        probe = probe_source(
            source.select_endpoint(ci), config.config_dir, expected, environ=environ
        )
    except ConfigError as exc:
        return [Diagnostic("CONFIG_ERROR", "error", str(exc), source=source.name)]
    except Exception as exc:  # noqa: BLE001 - mirrors JS: a failed probe is "unreachable"
        probe = Probe(reachable=False, error=str(exc))
    if policy == "if-reachable" and not probe.reachable and probe.health is None:
        return []
    return _stale_diagnostics(source.name, policy, probe, expected)


def run_check(
    config: ConsumerConfig,
    *,
    names: Sequence[str] | None = None,
    ci: bool = False,
    stale_policy: StalePolicy | None = None,
    tamper_check: bool | None = None,
    artifacts: bool = False,
    environ: Mapping[str, str] | None = None,
) -> Report:
    env = os.environ if environ is None else environ
    selected = config.selected(names)
    reports: dict[str, SourceReport] = {}
    for source in selected:
        try:
            reports[source.name] = validate_source(config, source)
        except Exception as exc:  # noqa: BLE001
            reports[source.name] = SourceReport(
                source=source.name,
                ok=False,
                document_count=0,
                diagnostics=[
                    Diagnostic("RUNTIME_ERROR", "error", f"{type(exc).__name__}: {exc}", source=source.name)
                ],
            )
    try:
        lock = read_lockfile(config.lockfile)
    except LockfileError as exc:
        return build_report(
            reports, [Diagnostic("LOCKFILE_INVALID", "error", str(exc))]
        )

    tamper = config.tamper_check if tamper_check is None else tamper_check
    for source in selected:
        report = reports[source.name]
        entry = lock.get(source.name)
        policy = stale_policy or source.stale_policy or config.stale_policy
        try:
            if tamper:
                report.diagnostics.extend(_tamper_diagnostics(config, source.name, entry))
            if artifacts:
                report.diagnostics.extend(_artifact_diagnostics(config, source, entry))
            if policy != "off":
                report.diagnostics.extend(
                    _stale_check(config, source, entry, policy, ci, env)
                )
        except Exception as exc:  # noqa: BLE001
            report.diagnostics.append(
                Diagnostic("RUNTIME_ERROR", "error", f"{type(exc).__name__}: {exc}", source=source.name)
            )
    return build_report(reports)
