import * as path from "node:path";
import type { SdlBridgeConfig, SourceConfig, SourceEndpoint } from "./config.js";
import {
  HttpConnector,
  type FetchLike,
  type HttpConnectorOptions,
} from "./connectors/http.js";
import { CommandConnector, runCommand } from "./connectors/command.js";
import { DocumentWatcher } from "./connectors/documents.js";
import { FileConnector, readSdlFile } from "./connectors/file.js";
import { ConfigError, ConnectorError } from "./errors.js";
import { matchSdlSnapshot, normalizeLocalSdl } from "./hash.js";
import {
  DEFAULT_LOCKFILE_NAME,
  LockfileManager,
  resolveAgainstConfigDir,
} from "./lockfile.js";
import { createLogger, type LogLevel, type Logger } from "./logger.js";
import { resolveCodegenDocuments } from "./pipeline/codegen.js";
import { resolveGeneratedOutputs } from "./pipeline/inputs.js";
import {
  SourceRunner,
  type SourceRunnerDependencies,
  type SyncResult,
} from "./pipeline/runner.js";
import {
  isInlineClientSdl,
  resolveClientSchemaPointer,
} from "./validator/client-schema.js";
import { isGeneratedFile, recordedOutputs } from "./validator/discover.js";

export interface BridgeCoordinatorOptions {
  config: SdlBridgeConfig;
  configPath: string;
  configDir?: string;
  /** Optional subset of source names (repeatable --source). */
  sourceNames?: string[];
  logger?: Logger | LogLevel;
  lockfile?: LockfileManager;
  fetchImpl?: FetchLike;
  /** Test/lifecycle overrides for connectors and runners. */
  http?: Pick<
    HttpConnectorOptions,
    "backoff" | "random" | "sleep" | "pollIntervalMs" | "timeoutMs"
  >;
  fileDebounceMs?: number;
  commandTimeoutMs?: number;
  runnerDependencies?: SourceRunnerDependencies;
}

export interface CoordinatorSyncOptions {
  /** Use `ciSource` when defined. */
  ci?: boolean;
  /** Bypass the hash/artifact short-circuit. */
  force?: boolean;
}

export interface SourceSyncResult {
  source: string;
  ok: boolean;
  result?: SyncResult;
  error?: Error;
}

interface StoppableConnector {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Owns all configured sources. Distinct sources run concurrently and fail in
 * isolation; each source's own runner serializes its artifact pipeline.
 */
export class BridgeCoordinator {
  readonly config: SdlBridgeConfig;
  readonly configPath: string;
  readonly configDir: string;
  readonly lockfile: LockfileManager;

  private readonly logger: Logger;
  private readonly sourceNames: string[] | undefined;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly httpOptions: BridgeCoordinatorOptions["http"];
  private readonly fileDebounceMs: number | undefined;
  private readonly commandTimeoutMs: number | undefined;
  private readonly runnerDependencies: SourceRunnerDependencies | undefined;

  private readonly runners = new Map<string, SourceRunner>();
  private readonly connectors = new Map<string, StoppableConnector>();
  private readonly documentWatchers = new Map<string, DocumentWatcher>();
  private running = false;

  constructor(options: BridgeCoordinatorOptions) {
    this.config = options.config;
    this.configPath = path.resolve(options.configPath);
    this.configDir = path.resolve(
      options.configDir ?? path.dirname(this.configPath),
    );
    this.logger = createLogger(options.logger ?? "info");
    this.sourceNames = options.sourceNames;
    this.fetchImpl = options.fetchImpl;
    this.httpOptions = options.http;
    this.fileDebounceMs = options.fileDebounceMs;
    this.commandTimeoutMs = options.commandTimeoutMs;
    this.runnerDependencies = options.runnerDependencies;
    this.lockfile =
      options.lockfile ??
      new LockfileManager({
        lockfilePath: this.config.lockfile ?? DEFAULT_LOCKFILE_NAME,
        configDir: this.configDir,
      });
  }

  /** One-shot sync of every selected source, run concurrently and isolated. */
  async sync(options: CoordinatorSyncOptions = {}): Promise<SourceSyncResult[]> {
    const selected = this.selectedSources();
    return Promise.all(
      selected.map(async ([sourceName, sourceConfig]) => {
        try {
          const result = await this.syncOne(sourceName, sourceConfig, options);
          return { source: sourceName, ok: true, result };
        } catch (error) {
          const resolved = error instanceof Error ? error : new Error(String(error));
          this.logger.error(`[${sourceName}] sync failed: ${resolved.message}`);
          return { source: sourceName, ok: false, error: resolved };
        }
      }),
    );
  }

  /** Start watchers/SSE subscriptions for every selected source. */
  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    const selected = this.selectedSources();
    this.running = true;

    await Promise.all(
      selected.map(async ([sourceName, sourceConfig]) => {
        try {
          await this.startOne(sourceName, sourceConfig);
        } catch (error) {
          const resolved = error instanceof Error ? error : new Error(String(error));
          this.logger.error(
            `[${sourceName}] failed to start watcher: ${resolved.message}`,
          );
        }
      }),
    );
  }

  /** Abort every connector/watcher and drain in-flight source pipelines. */
  async stop(): Promise<void> {
    this.running = false;
    const documentWatchers = [...this.documentWatchers.values()];
    this.documentWatchers.clear();
    await Promise.allSettled(
      documentWatchers.map((watcher) => watcher.stop()),
    );
    const connectors = [...this.connectors.values()];
    this.connectors.clear();
    await Promise.allSettled(connectors.map((connector) => connector.stop()));
    await Promise.allSettled(
      [...this.runners.values()].map((runner) => runner.idle()),
    );
  }

  private selectedSources(): Array<[string, SourceConfig]> {
    if (this.sourceNames === undefined || this.sourceNames.length === 0) {
      return Object.entries(this.config.sources);
    }
    const uniqueNames = [...new Set(this.sourceNames)];
    const missing = uniqueNames.filter(
      (sourceName) => this.config.sources[sourceName] === undefined,
    );
    if (missing.length > 0) {
      throw new ConfigError(
        `Unknown source${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. Configured sources: ${Object.keys(this.config.sources).join(", ")}`,
      );
    }
    return uniqueNames.map((sourceName) => [
      sourceName,
      this.config.sources[sourceName]!,
    ]);
  }

  private runnerFor(sourceName: string, sourceConfig: SourceConfig): SourceRunner {
    const existing = this.runners.get(sourceName);
    if (existing !== undefined) {
      return existing;
    }
    const runner = new SourceRunner({
      sourceName,
      sourceConfig,
      sources: this.config.sources,
      configDir: this.configDir,
      lockfile: this.lockfile,
      logger: this.logger,
      ...(this.config.validation === undefined
        ? {}
        : { validation: this.config.validation }),
      ...(this.runnerDependencies === undefined
        ? {}
        : { dependencies: this.runnerDependencies }),
    });
    this.runners.set(sourceName, runner);
    return runner;
  }

  private resolveSyncEndpoint(sourceConfig: SourceConfig, ci: boolean): SourceEndpoint {
    return ci && sourceConfig.ciSource !== undefined
      ? sourceConfig.ciSource
      : sourceConfig.source;
  }

  private async syncOne(
    sourceName: string,
    sourceConfig: SourceConfig,
    options: CoordinatorSyncOptions,
  ): Promise<SyncResult> {
    const runner = this.runnerFor(sourceName, sourceConfig);
    const endpoint = this.resolveSyncEndpoint(sourceConfig, options.ci ?? false);

    switch (endpoint.type) {
      case "http":
        return this.syncHttp(sourceName, runner, endpoint, options.force ?? false);
      case "file": {
        const payload = await readSdlFile(
          resolveAgainstConfigDir(this.configDir, endpoint.path),
        );
        return runner.sync(normalizeLocalSdl(payload.bytes), { force: options.force });
      }
      case "command": {
        const result = await runCommand({
          cmd: endpoint.cmd,
          cwd: resolveAgainstConfigDir(
            this.configDir,
            endpoint.cwd ?? ".",
          ),
          timeoutMs: this.commandTimeoutMs,
        });
        return runner.sync(normalizeLocalSdl(result.bytes), { force: options.force });
      }
    }
  }

  private async syncHttp(
    sourceName: string,
    runner: SourceRunner,
    endpoint: Extract<SourceEndpoint, { type: "http" }>,
    force: boolean,
  ): Promise<SyncResult> {
    const entry = await this.lockfile.getSource(sourceName);
    const connector = new HttpConnector({
      url: endpoint.url,
      headers: endpoint.headers,
      pollIntervalMs: this.httpOptions?.pollIntervalMs ?? endpoint.pollIntervalMs,
      timeoutMs: this.httpOptions?.timeoutMs ?? endpoint.timeoutMs,
      logger: this.logger,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.httpOptions?.backoff === undefined
        ? {}
        : { backoff: this.httpOptions.backoff }),
      ...(this.httpOptions?.random === undefined
        ? {}
        : { random: this.httpOptions.random }),
      ...(this.httpOptions?.sleep === undefined
        ? {}
        : { sleep: this.httpOptions.sleep }),
      initialHash: entry?.sdlHash ?? null,
    });

    let outcome = await connector.fetchOnce({
      force,
      etagHash: force ? null : (entry?.sdlHash ?? null),
    });

    if (outcome.kind === "unchanged") {
      const hash = outcome.hash ?? entry?.sdlHash;
      if (hash !== null && hash !== undefined) {
        const unchanged = await runner.unchangedResult(hash);
        if (unchanged !== null) {
          return unchanged;
        }
      }
      // Local artifacts are missing or tampered: re-download unconditionally.
      outcome = await connector.fetchOnce({ force: true });
    }

    if (outcome.kind !== "sdl") {
      throw new ConnectorError(
        `[${sourceName}] source returned no SDL bytes after a forced fetch`,
      );
    }
    return runner.sync(outcome.payload, { force });
  }

  private async startOne(
    sourceName: string,
    sourceConfig: SourceConfig,
  ): Promise<void> {
    const runner = this.runnerFor(sourceName, sourceConfig);
    // Start document watching before the connector runs its initial codegen so
    // edits during that window are not lost.
    await this.startDocumentWatcher(sourceName, sourceConfig, runner);

    try {
      await this.startConnector(sourceName, sourceConfig, runner);
    } catch (error) {
      const watcher = this.documentWatchers.get(sourceName);
      if (watcher !== undefined) {
        this.documentWatchers.delete(sourceName);
        await watcher.stop().catch(() => undefined);
      }
      throw error;
    }
  }

  private async startConnector(
    sourceName: string,
    sourceConfig: SourceConfig,
    runner: SourceRunner,
  ): Promise<void> {
    const endpoint = sourceConfig.source;

    switch (endpoint.type) {
      case "http": {
        const entry = await this.lockfile.getSource(sourceName);
        const connector = new HttpConnector({
          url: endpoint.url,
          headers: endpoint.headers,
          pollIntervalMs:
            this.httpOptions?.pollIntervalMs ?? endpoint.pollIntervalMs,
          timeoutMs: this.httpOptions?.timeoutMs ?? endpoint.timeoutMs,
          logger: this.logger,
          ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
          ...(this.httpOptions?.backoff === undefined
            ? {}
            : { backoff: this.httpOptions.backoff }),
          ...(this.httpOptions?.random === undefined
            ? {}
            : { random: this.httpOptions.random }),
          ...(this.httpOptions?.sleep === undefined
            ? {}
            : { sleep: this.httpOptions.sleep }),
          initialHash: entry?.sdlHash ?? null,
          onSchema: async (payload, reason) => {
            this.logger.debug(
              `[${sourceName}] received schema (${reason}, ${payload.hash.slice(0, 12)})`,
            );
            await runner.sync(payload);
          },
          onUnchanged: async ({ hash, reason }) => {
            const current = await runner.localStateIsCurrent(hash);
            this.logger.debug(
              `[${sourceName}] 304 Not Modified (${reason}); local artifacts ${current ? "intact" : "missing/tampered"}`,
            );
            return current;
          },
          onSchemaError: async (event) => {
            this.logger.warn(
              `[${sourceName}] backend schema error: ${event.message}`,
            );
          },
        });
        this.connectors.set(sourceName, connector);
        await connector.start();
        break;
      }
      case "file": {
        const connector = new FileConnector({
          path: resolveAgainstConfigDir(this.configDir, endpoint.path),
          ...(this.fileDebounceMs === undefined
            ? {}
            : { debounceMs: this.fileDebounceMs }),
          logger: this.logger,
          onSchema: async (payload) => {
            await runner.sync(payload);
          },
        });
        this.connectors.set(sourceName, connector);
        await connector.start();
        break;
      }
      case "command": {
        const connector = new CommandConnector({
          cmd: endpoint.cmd,
          cwd: resolveAgainstConfigDir(this.configDir, endpoint.cwd ?? "."),
          ...(endpoint.watchPaths === undefined
            ? {}
            : { watchPaths: endpoint.watchPaths }),
          ...(this.commandTimeoutMs === undefined
            ? {}
            : { timeoutMs: this.commandTimeoutMs }),
          logger: this.logger,
          onSchema: async (payload) => {
            await runner.sync(payload);
          },
        });
        this.connectors.set(sourceName, connector);
        await connector.start();
        break;
      }
    }
  }

  /** Globs of every document the source's codegen or custom hook reads. */
  private async documentPatterns(sourceConfig: SourceConfig): Promise<string[]> {
    const codegen = await resolveCodegenDocuments(
      sourceConfig,
      this.configDir,
      this.runnerDependencies?.codegen,
    );
    const cwd = path.relative(this.configDir, codegen?.cwd ?? this.configDir);
    return [
      ...(codegen?.patternGroups ?? []).flat().map((pattern) =>
        cwd === "" || pattern.startsWith("!") || path.isAbsolute(pattern)
          ? pattern
          : `${cwd}/${pattern}`,
      ),
      ...(sourceConfig.outputs.custom === undefined ? [] : sourceConfig.documents),
    ];
  }

  /**
   * Codegen outputs also depend on source documents. Watch those documents so
   * an operation edit regenerates types immediately, even when the backend
   * keeps returning `304 Not Modified`.
   */
  private async startDocumentWatcher(
    sourceName: string,
    sourceConfig: SourceConfig,
    runner: SourceRunner,
  ): Promise<void> {
    if (sourceConfig.outputs.codegen === undefined) {
      return;
    }

    // A file-backed client schema affects generated output too: watch it even
    // when the source declares no document globs.
    const clientSchema = resolveClientSchemaPointer(
      this.config.validation,
      this.configDir,
    );
    const clientSchemaPath =
      clientSchema === undefined || isInlineClientSdl(clientSchema)
        ? undefined
        : clientSchema;
    const patterns = await this.documentPatterns(sourceConfig);
    if (patterns.length === 0 && clientSchemaPath === undefined) {
      return;
    }

    const outputs = await resolveGeneratedOutputs(
      Object.values(this.config.sources),
      this.configDir,
      this.runnerDependencies?.codegen,
    );
    const ignorePaths = [
      runner.sdlPath,
      this.lockfile.lockfilePath,
      ...recordedOutputs(
        await this.lockfile.read(),
        Object.keys(this.config.sources),
        outputs,
        this.configDir,
      ),
    ];

    const watcher = new DocumentWatcher({
      configDir: this.configDir,
      patterns,
      ...(clientSchemaPath === undefined
        ? {}
        : { files: [clientSchemaPath] }),
      ignorePaths,
      isIgnored: (file) => isGeneratedFile(outputs, file),
      ...(this.fileDebounceMs === undefined
        ? {}
        : { debounceMs: this.fileDebounceMs }),
      logger: this.logger,
      onChange: async () => {
        let payload;
        try {
          payload = await readSdlFile(runner.sdlPath);
        } catch (error) {
          this.logger.debug(
            `[${sourceName}] document change ignored: local SDL unavailable (${error instanceof Error ? error.message : String(error)})`,
          );
          return;
        }
        // On a CRLF checkout, keep the upstream's hash instead of recording the
        // hash of the converted bytes.
        const entry = await this.lockfile.getSource(sourceName);
        const original =
          entry === undefined
            ? null
            : matchSdlSnapshot(payload.bytes, entry.sdlHash);
        if (entry !== undefined && original !== null) {
          payload = { bytes: original, hash: entry.sdlHash };
        }
        this.logger.debug(
          `[${sourceName}] documents changed; regenerating from local SDL`,
        );
        await runner.sync(payload);
      },
    });
    this.documentWatchers.set(sourceName, watcher);

    try {
      await watcher.start();
    } catch (error) {
      this.documentWatchers.delete(sourceName);
      await watcher.stop().catch(() => undefined);
      this.logger.warn(
        `[${sourceName}] failed to start document watcher: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
