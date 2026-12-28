import * as path from "node:path";
import { readFileIfExists } from "./atomic-fs.js";
import {
  isStaticSdlUrl,
  stripTrailingSlashes,
  HttpConnector,
  type FetchLike,
} from "./connectors/http.js";
import { runCommand } from "./connectors/command.js";
import { readSdlFile } from "./connectors/file.js";
import { fetchWithSafeRedirects } from "./connectors/redirects.js";
import type {
  SdlBridgeConfig,
  SourceConfig,
  SourceEndpoint,
  StalePolicy,
} from "./config.js";
import {
  hashArtifactBytes,
  isSha256Hex,
  matchSdlSnapshot,
  normalizeLocalSdl,
} from "./hash.js";
import {
  DEFAULT_LOCKFILE_NAME,
  resolveAgainstConfigDir,
  readLockfile,
  toPosixRelative,
  type Lockfile,
  type LockfileSourceEntry,
} from "./lockfile.js";
import type { Logger } from "./logger.js";
import {
  computeExitCode,
  errorMessage,
  EXIT_CODES,
  type Diagnostic,
  type DiagnosticSeverity,
  type SourceReport,
  type ValidationReport,
} from "./validator/diagnostics.js";
import {
  resolveSdlPath,
  validate,
  type ValidateOptions,
} from "./validator/validate.js";
import {
  generateCodegen,
  resolveCodegenDocuments,
  type CodegenDependencies,
} from "./pipeline/codegen.js";
import { resolveGeneratedOutputs } from "./pipeline/inputs.js";
import { resolveClientSchemaPointer } from "./validator/client-schema.js";
import { exclusionGlobs, recordedOutputs } from "./validator/discover.js";

export const DEFAULT_PROBE_TIMEOUT_MS = 1500;
export const DEFAULT_STALE_POLICY: StalePolicy = "if-reachable";

export interface CheckOptions extends ValidateOptions {
  config: SdlBridgeConfig;
  /** Use `source.ciSource` when configured (repeatable --ci). */
  ci?: boolean;
  /** CLI override for every source's stale policy. */
  stalePolicy?: StalePolicy;
  /** CLI override for tamper checking. Defaults to config.tamperCheck ?? true. */
  tamperCheck?: boolean;
  /** Reachability probe timeout. Default: 1500ms. */
  probeTimeoutMs?: number;
  /** Verify codegen outputs by generating in memory without writing files. */
  artifacts?: boolean;
  /** Injectable fetch implementation, primarily for tests. */
  fetchImpl?: FetchLike;
  /** Injectable codegen module/writer overrides, primarily for tests. */
  codegenDependencies?: CodegenDependencies;
  logger?: Logger;
}

export type CheckTargetOptions = Omit<CheckOptions, "config">;

/** The guard returns the same report shape as offline validation. */
export type CheckReport = ValidationReport;

interface HealthSnapshot {
  status: string;
  hash: string | null;
}

interface EndpointProbe {
  reachable: boolean;
  hash?: string;
  health?: HealthSnapshot;
  error?: string;
}

function effectiveStalePolicy(
  config: SdlBridgeConfig,
  sourceConfig: SourceConfig,
  override: StalePolicy | undefined,
): StalePolicy {
  return override ?? sourceConfig.stalePolicy ?? config.stalePolicy ?? DEFAULT_STALE_POLICY;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function tamperDiagnostics(
  sourceName: string,
  entry: LockfileSourceEntry | undefined,
  configDir: string,
): Promise<Diagnostic[]> {
  if (entry === undefined) {
    return [];
  }
  const diagnostics: Diagnostic[] = [];
  for (const [artifactPath, expectedHash] of Object.entries(entry.artifacts)) {
    const absolutePath = resolveAgainstConfigDir(configDir, artifactPath);
    let bytes: Buffer | null;
    try {
      bytes = await readFileIfExists(absolutePath);
    } catch (error) {
      diagnostics.push({
        code: "RUNTIME_ERROR",
        severity: "error",
        message: `Failed to hash tracked artifact ${artifactPath}: ${errorMessage(error)}`,
        source: sourceName,
        file: artifactPath,
      });
      continue;
    }
    if (bytes === null) {
      diagnostics.push({
        code: "MISSING_ARTIFACT",
        severity: "error",
        message: `Tracked artifact is missing: ${artifactPath}.`,
        source: sourceName,
        file: artifactPath,
        hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
      });
      continue;
    }
    const actualHash = hashArtifactBytes(bytes);
    if (actualHash !== expectedHash) {
      diagnostics.push({
        code: "TAMPERED_ARTIFACT",
        severity: "error",
        message:
          `Tracked artifact has been modified: ${artifactPath} ` +
          `(lockfile ${expectedHash.slice(0, 12)}, disk ${actualHash.slice(0, 12)}).`,
        source: sourceName,
        file: artifactPath,
        hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
      });
    }
  }
  return diagnostics;
}

/**
 * `check --artifacts`: generate codegen outputs in memory against the local SDL
 * and compare them with the working tree and lockfile, without writing anything.
 * Also reports recorded artifacts that the current config no longer produces.
 */
async function artifactFreshnessDiagnostics(
  sourceName: string,
  sources: SdlBridgeConfig["sources"],
  configDir: string,
  lockfile: Lockfile,
  validation: SdlBridgeConfig["validation"],
  options: {
    codegenDependencies?: CodegenDependencies;
    logger?: Logger;
  },
): Promise<Diagnostic[]> {
  const sourceConfig = sources[sourceName]!;
  const entry = lockfile.sources[sourceName];
  const codegenConfig = sourceConfig.outputs.codegen;
  if (codegenConfig === undefined) {
    return orphanDiagnostics(sourceName, sourceConfig, entry, configDir, []);
  }

  const sdlPath = resolveSdlPath(sourceName, sourceConfig, configDir);
  const sdlBytes = await readFileIfExists(sdlPath);
  if (sdlBytes === null) {
    // Validation already reports SDL_MISSING; generation cannot run.
    return [];
  }

  const clientSchema = resolveClientSchemaPointer(validation, configDir);

  let generated;
  try {
    // Hide the same files from codegen as `sync` does.
    const outputs = await resolveGeneratedOutputs(
      Object.values(sources),
      configDir,
      options.codegenDependencies,
    );
    for (const recorded of recordedOutputs(
      lockfile,
      Object.keys(sources),
      outputs,
      configDir,
    )) {
      outputs.paths.add(recorded);
    }
    const documents = await resolveCodegenDocuments(
      sourceConfig,
      configDir,
      options.codegenDependencies,
    );
    generated = await generateCodegen({
      sourceName,
      configDir,
      config: codegenConfig,
      schemaPath: sdlPath,
      ...(clientSchema === undefined ? {} : { clientSchema }),
      documents: sourceConfig.documents,
      excludeDocuments: exclusionGlobs(outputs, documents?.cwd ?? configDir),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.codegenDependencies === undefined
        ? {}
        : { dependencies: options.codegenDependencies }),
    });
  } catch (error) {
    return [
      {
        code: "RUNTIME_ERROR",
        severity: "error",
        message: `Failed to generate codegen artifacts for source "${sourceName}": ${errorMessage(error)}`,
        source: sourceName,
        hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
      },
    ];
  }

  const diagnostics: Diagnostic[] = [];
  for (const file of generated) {
    const reasons: string[] = [];
    let diskBytes: Buffer | null;
    try {
      diskBytes = await readFileIfExists(file.path);
    } catch (error) {
      diagnostics.push({
        code: "RUNTIME_ERROR",
        severity: "error",
        message: `Failed to read generated artifact ${file.relativePath}: ${errorMessage(error)}`,
        source: sourceName,
        file: file.relativePath,
      });
      continue;
    }

    if (diskBytes === null) {
      reasons.push("the file is missing");
    } else {
      const diskHash = hashArtifactBytes(diskBytes);
      if (diskHash !== file.hash) {
        reasons.push(
          `disk content ${diskHash.slice(0, 12)} does not match generated content ${file.hash.slice(0, 12)}`,
        );
      }
    }

    const lockedHash = entry?.artifacts[file.relativePath];
    if (lockedHash === undefined) {
      reasons.push("the lockfile has no entry for it");
    } else if (lockedHash !== file.hash) {
      reasons.push(
        `lockfile ${lockedHash.slice(0, 12)} does not match generated content ${file.hash.slice(0, 12)}`,
      );
    }

    if (reasons.length > 0) {
      diagnostics.push({
        code: "STALE_ARTIFACT",
        severity: "error",
        message: `Generated artifact is stale: ${file.relativePath} (${reasons.join("; ")}).`,
        source: sourceName,
        file: file.relativePath,
        hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
      });
    }
  }
  diagnostics.push(
    ...orphanDiagnostics(
      sourceName,
      sourceConfig,
      entry,
      configDir,
      generated.map((file) => file.relativePath),
    ),
  );
  return diagnostics;
}

/** Artifacts that the lockfile records but the current config does not produce. */
function orphanDiagnostics(
  sourceName: string,
  sourceConfig: SourceConfig,
  entry: LockfileSourceEntry | undefined,
  configDir: string,
  generated: readonly string[],
): Diagnostic[] {
  if (entry === undefined) {
    return [];
  }
  const expected = new Set([
    entry.sdlPath,
    ...generated,
    ...(sourceConfig.outputs.custom?.outputs ?? []).map((output) =>
      toPosixRelative(configDir, output),
    ),
  ]);
  return Object.keys(entry.artifacts)
    .filter((artifact) => !expected.has(artifact))
    .sort()
    .map((artifact) => ({
      code: "STALE_ARTIFACT",
      severity: "error",
      message: `Artifact is no longer generated by the current config: ${artifact}.`,
      source: sourceName,
      file: artifact,
      hint: `Run: npx sdl-bridge sync --source ${sourceName}. Then delete the file if nothing uses it.`,
    }));
}

async function fetchHealth(
  endpoint: Extract<SourceEndpoint, { type: "http" }>,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<HealthSnapshot | "not-v1" | { error: string }> {
  const url = `${stripTrailingSlashes(endpoint.url)}/v1/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchWithSafeRedirects(
      fetchImpl,
      url,
      { headers: new Headers(endpoint.headers), signal: controller.signal },
      Object.keys(endpoint.headers ?? {}),
    );
    if (response.status === 404 || response.status === 405) {
      await response.body?.cancel().catch(() => undefined);
      return "not-v1";
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { error: `HTTP ${response.status}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return "not-v1";
    }
    if (!isRecord(body) || typeof body.status !== "string") {
      return "not-v1";
    }
    return {
      status: body.status,
      hash: isSha256Hex(body.hash) ? body.hash : null,
    };
  } catch (error) {
    return { error: errorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeHttpEndpoint(
  endpoint: Extract<SourceEndpoint, { type: "http" }>,
  expectedHash: string | null,
  options: {
    fetchImpl: FetchLike;
    timeoutMs: number;
  },
): Promise<EndpointProbe> {
  const staticUrl = isStaticSdlUrl(endpoint.url);
  const connector = new HttpConnector({
    url: endpoint.url,
    ...(endpoint.headers === undefined ? {} : { headers: endpoint.headers }),
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const [healthResult, schemaResult] = await Promise.all([
    staticUrl
      ? Promise.resolve<HealthSnapshot | "not-v1" | { error: string }>("not-v1")
      : fetchHealth(endpoint, options.fetchImpl, options.timeoutMs),
    connector
      .fetchOnce({ etagHash: expectedHash })
      .then((outcome) =>
        outcome.kind === "sdl" ? { hash: outcome.payload.hash } : { hash: outcome.hash ?? expectedHash },
      )
      .catch((error: unknown) => ({ error: errorMessage(error) })),
  ]);

  const health =
    healthResult === "not-v1" || "error" in healthResult ? undefined : healthResult;

  if ("hash" in schemaResult) {
    return {
      reachable: true,
      hash: schemaResult.hash ?? undefined,
      ...(health === undefined ? {} : { health }),
    };
  }

  // A health endpoint that explicitly reports a schema/extraction error is
  // still a reachable source; preserve that signal for the caller.
  if (health !== undefined) {
    return {
      reachable: true,
      health,
      error: schemaResult.error,
    };
  }

  return { reachable: false, error: schemaResult.error };
}

/**
 * The hash `sync` would record for SDL from a file or command. If the lockfile
 * has the hash of the unconverted CRLF bytes, that is not drift either.
 */
function localSdlHash(bytes: Uint8Array, expectedHash: string | null): string {
  return expectedHash !== null && matchSdlSnapshot(bytes, expectedHash) !== null
    ? expectedHash
    : normalizeLocalSdl(bytes).hash;
}

async function probeEndpoint(
  endpoint: SourceEndpoint,
  configDir: string,
  expectedHash: string | null,
  options: {
    fetchImpl: FetchLike;
    timeoutMs: number | undefined;
  },
): Promise<EndpointProbe> {
  switch (endpoint.type) {
    case "http":
      return probeHttpEndpoint(endpoint, expectedHash, {
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs ?? endpoint.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      });
    case "file": {
      try {
        const payload = await readSdlFile(
          resolveAgainstConfigDir(configDir, endpoint.path),
        );
        return { reachable: true, hash: localSdlHash(payload.bytes, expectedHash) };
      } catch (error) {
        return { reachable: false, error: errorMessage(error) };
      }
    }
    case "command": {
      try {
        const result = await runCommand({
          cmd: endpoint.cmd,
          cwd: resolveAgainstConfigDir(configDir, endpoint.cwd ?? "."),
          timeoutMs: options.timeoutMs ?? 30_000,
        });
        return { reachable: true, hash: localSdlHash(result.bytes, expectedHash) };
      } catch (error) {
        return { reachable: false, error: errorMessage(error) };
      }
    }
  }
}

function staleDiagnostic(
  sourceName: string,
  policy: StalePolicy,
  probe: EndpointProbe,
  expectedHash: string | null,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const severity: DiagnosticSeverity =
    policy === "strict" || policy === "if-reachable" ? "error" : "warning";

  let reportedStale = false;
  if (probe.health !== undefined) {
    if (probe.health.status === "error" || probe.health.status === "initializing") {
      diagnostics.push({
        code: "SOURCE_HEALTH_ERROR",
        severity: policy === "strict" ? "error" : "warning",
        message:
          probe.health.status === "error"
            ? `Source ${sourceName} reports a schema extraction error (v1 health status "error").`
            : `Source ${sourceName} is not ready (v1 health status "initializing").`,
        source: sourceName,
        hint:
          policy === "strict"
            ? "Fix the backend schema extraction error before running CI."
            : "The live endpoint is serving a last-known-good schema.",
      });
    }
    if (
      probe.health.status === "ready" &&
      probe.health.hash !== null &&
      expectedHash !== null &&
      probe.health.hash !== expectedHash
    ) {
      diagnostics.push({
        code: "STALE_SOURCE",
        severity,
        message:
          `Source ${sourceName} health hash ${probe.health.hash.slice(0, 12)} ` +
          `does not match lockfile ${expectedHash.slice(0, 12)}.`,
        source: sourceName,
        hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
      });
      reportedStale = true;
    }
  }

  if (!probe.reachable) {
    if (policy === "strict") {
      diagnostics.push({
        code: "SOURCE_UNREACHABLE",
        severity: "error",
        message: `Source ${sourceName} is unreachable under stalePolicy "strict": ${probe.error ?? "unknown error"}`,
        source: sourceName,
        hint: "Ensure the source endpoint is available or change stalePolicy.",
      });
    } else if (policy === "warn") {
      diagnostics.push({
        code: "SOURCE_UNREACHABLE",
        severity: "warning",
        message: `Source ${sourceName} is unreachable: ${probe.error ?? "unknown error"}`,
        source: sourceName,
      });
    }
    return diagnostics;
  }

  if (probe.error !== undefined) {
    diagnostics.push({
      code: "SOURCE_UNREACHABLE",
      severity: policy === "strict" ? "error" : "warning",
      message: `Source ${sourceName} could not provide its SDL: ${probe.error}`,
      source: sourceName,
    });
  }

  if (!reportedStale && probe.hash !== undefined && expectedHash !== null && probe.hash !== expectedHash) {
    diagnostics.push({
      code: "STALE_SOURCE",
      severity,
      message:
        `Source ${sourceName} hash ${probe.hash.slice(0, 12)} does not match ` +
        `lockfile ${expectedHash.slice(0, 12)}.`,
      source: sourceName,
      hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
    });
  } else if (expectedHash === null) {
    diagnostics.push({
      code: "STALE_SOURCE",
      // Without an SDL from the source, `sync` could not create the entry either.
      severity:
        probe.hash !== undefined ? severity : policy === "strict" ? "error" : "warning",
      message: `Source ${sourceName} has no lockfile entry to compare against.`,
      source: sourceName,
      hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
    });
  }

  return diagnostics;
}

function mergedReport(sources: Record<string, SourceReport>): CheckReport {
  const diagnostics = Object.values(sources).flatMap(
    (source) => source.diagnostics,
  );
  const exitCode = computeExitCode(diagnostics);
  for (const source of Object.values(sources)) {
    source.ok = computeExitCode(source.diagnostics) === EXIT_CODES.OK;
  }
  return {
    ok: exitCode === EXIT_CODES.OK,
    exitCode,
    sources,
    diagnostics,
  };
}

/**
 * Full guard entrypoint for pre-commit and CI: always-on offline validation,
 * artifact tamper verification, and the configured stale policy.
 *
 * Accepts either `check({ config, configDir })` or the two-argument
 * `check(config, { configDir })` form.
 */
export async function check(options: CheckOptions): Promise<CheckReport>;
export async function check(
  config: SdlBridgeConfig,
  options?: CheckTargetOptions,
): Promise<CheckReport>;
export async function check(
  configOrOptions: CheckOptions | SdlBridgeConfig,
  maybeOptions?: CheckTargetOptions,
): Promise<CheckReport> {
  const options: CheckOptions =
    "config" in configOrOptions
      ? configOrOptions
      : { ...(maybeOptions ?? {}), config: configOrOptions };
  const configDir = path.resolve(options.configDir ?? process.cwd());
  const validation = await validate(options.config, {
    ...options,
    configDir,
  });

  // A config-level failure leaves no source to guard; return it verbatim.
  if (Object.keys(validation.sources).length === 0) {
    return validation;
  }

  const sources: Record<string, SourceReport> = {};
  for (const [sourceName, report] of Object.entries(validation.sources)) {
    sources[sourceName] = {
      ...report,
      diagnostics: [...report.diagnostics],
    };
  }

  let lockfile: Lockfile;
  try {
    lockfile = await readLockfile(
      path.resolve(
        configDir,
        options.config.lockfile ?? DEFAULT_LOCKFILE_NAME,
      ),
    );
  } catch (error) {
    const lockfileDiagnostic: Diagnostic = {
      code: "LOCKFILE_INVALID",
      severity: "error",
      message: `Invalid lockfile: ${errorMessage(error)}`,
      hint: "Delete or regenerate .sdl-bridge.lock.json with: npx sdl-bridge sync",
    };
    return {
      ok: false,
      exitCode: computeExitCode([
        ...Object.values(sources).flatMap((source) => source.diagnostics),
        lockfileDiagnostic,
      ]),
      sources,
      diagnostics: [
        ...Object.values(sources).flatMap((source) => source.diagnostics),
        lockfileDiagnostic,
      ],
    };
  }

  const tamperEnabled = options.tamperCheck ?? options.config.tamperCheck ?? true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.probeTimeoutMs;
  const selected = Object.keys(validation.sources);

  for (const sourceName of selected) {
    const sourceConfig = options.config.sources[sourceName];
    if (sourceConfig === undefined) {
      continue;
    }
    const report = sources[sourceName]!;
    const entry = lockfile.sources[sourceName];
    const validationHasErrors = report.diagnostics.some(
      (diagnostic) => diagnostic.severity === "error",
    );

    if (tamperEnabled) {
      report.diagnostics.push(
        ...(await tamperDiagnostics(sourceName, entry, configDir)),
      );
    }

    if (options.artifacts === true && !validationHasErrors) {
      report.diagnostics.push(
        ...(await artifactFreshnessDiagnostics(
          sourceName,
          options.config.sources,
          configDir,
          lockfile,
          options.config.validation,
          {
            ...(options.codegenDependencies === undefined
              ? {}
              : { codegenDependencies: options.codegenDependencies }),
            ...(options.logger === undefined ? {} : { logger: options.logger }),
          },
        )),
      );
    }

    const policy = effectiveStalePolicy(
      options.config,
      sourceConfig,
      options.stalePolicy,
    );
    if (policy === "off") {
      continue;
    }

    const endpoint =
      options.ci === true && sourceConfig.ciSource !== undefined
        ? sourceConfig.ciSource
        : sourceConfig.source;
    const expectedHash = entry?.sdlHash ?? null;
    let probe: EndpointProbe;
    try {
      probe = await probeEndpoint(endpoint, configDir, expectedHash, {
        fetchImpl,
        timeoutMs,
      });
    } catch (error) {
      probe = { reachable: false, error: errorMessage(error) };
    }

    if (
      policy === "if-reachable" &&
      !probe.reachable &&
      probe.health === undefined
    ) {
      options.logger?.info(
        `[${sourceName}] source offline; skipped staleness check`,
      );
      continue;
    }

    const diagnostics = staleDiagnostic(
      sourceName,
      policy,
      probe,
      expectedHash,
    );
    report.diagnostics.push(...diagnostics);
  }

  return mergedReport(sources);
}
