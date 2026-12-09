import {
  BridgeCoordinator,
  SdlBridgeError,
  createLogger,
  loadConfig,
  type LoadedConfig,
  type LogLevel,
  type Logger,
} from "@sdl-bridge/core";
import { createUnplugin } from "unplugin";

export const SDL_BRIDGE_PLUGIN_NAME = "sdl-bridge";

export interface SdlBridgePluginOptions {
  /** Explicit sdl-bridge config path. Defaults to searching upward from cwd. */
  configPath?: string;
  /** Automatically run the multi-source watcher during dev server sessions. Default: true. */
  watchInDev?: boolean;
  /** Run offline GraphQL operation validation during production builds. Default: false. */
  validateOnBuild?: boolean;
  /** Log verbosity. Default: "info". */
  logLevel?: LogLevel;
  /**
   * Advanced/test hook: replace the offline validator. When omitted, the plugin
   * lazily calls `validate()` exported by `@sdl-bridge/core` (Task 4).
   */
  validate?: SdlBridgeValidateHook;
  /**
   * Advanced/test hook: replace coordinator creation (for example to share a
   * coordinator with other tooling).
   */
  createCoordinator?: SdlBridgeCoordinatorFactory;
}

export interface SdlBridgeValidationIssue {
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

export interface SdlBridgeValidationResult {
  ok: boolean;
  errors?: readonly SdlBridgeValidationIssue[];
}

export type SdlBridgeValidateHook = (
  loaded: LoadedConfig,
  logger: Logger,
) => SdlBridgeValidationResult | Promise<SdlBridgeValidationResult>;

export interface SdlBridgeCoordinatorLike {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface SdlBridgeCoordinatorFactoryContext {
  loaded: LoadedConfig;
  logger: Logger;
}

export type SdlBridgeCoordinatorFactory = (
  context: SdlBridgeCoordinatorFactoryContext,
) => SdlBridgeCoordinatorLike | Promise<SdlBridgeCoordinatorLike>;

interface ResolvedOptions {
  configPath?: string;
  watchInDev: boolean;
  validateOnBuild: boolean;
  logLevel: LogLevel;
  validate?: SdlBridgeValidateHook;
  createCoordinator?: SdlBridgeCoordinatorFactory;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeIssue(value: unknown): SdlBridgeValidationIssue {
  if (isRecord(value)) {
    return {
      message:
        typeof value.message === "string" ? value.message : JSON.stringify(value),
      ...(typeof value.file === "string" ? { file: value.file } : {}),
      ...(typeof value.line === "number" ? { line: value.line } : {}),
      ...(typeof value.column === "number" ? { column: value.column } : {}),
    };
  }
  return { message: String(value) };
}

/** Accept the shapes Task 4's validator may reasonably return. */
function normalizeValidationResult(value: unknown): SdlBridgeValidationResult {
  if (typeof value === "boolean") {
    return { ok: value };
  }
  if (Array.isArray(value)) {
    const errors = value.map(normalizeIssue);
    return { ok: errors.length === 0, errors };
  }
  if (isRecord(value)) {
    const diagnosticErrors = Array.isArray(value.diagnostics)
      ? value.diagnostics.filter(
          (diagnostic) =>
            !isRecord(diagnostic) || diagnostic.severity !== "warning",
        )
      : undefined;
    const rawErrors = Array.isArray(value.errors)
      ? value.errors
      : Array.isArray(value.issues)
        ? value.issues
        : (diagnosticErrors ?? []);
    const errors = rawErrors.map(normalizeIssue);
    const ok =
      typeof value.ok === "boolean"
        ? value.ok
        : typeof value.valid === "boolean"
          ? value.valid
          : errors.length === 0;
    return { ok, errors };
  }
  throw new SdlBridgeError(
    "@sdl-bridge/core validate() returned an unsupported result",
    { code: "VALIDATION_ERROR" },
  );
}

/** Lazily call the core offline validator so non-validating builds pay nothing. */
async function defaultValidate(loaded: LoadedConfig): Promise<SdlBridgeValidationResult> {
  const core = (await import("@sdl-bridge/core")) as unknown as {
    validate?: (
      config: LoadedConfig["config"],
      options: { configPath: string; configDir: string },
    ) => unknown;
  };
  if (typeof core.validate !== "function") {
    throw new SdlBridgeError(
      "@sdl-bridge/unplugin validateOnBuild requires @sdl-bridge/core's offline validate(); pass options.validate to supply a validator",
      { code: "VALIDATION_ERROR" },
    );
  }
  return normalizeValidationResult(
    await core.validate(loaded.config, {
      configPath: loaded.configPath,
      configDir: loaded.configDir,
    }),
  );
}

function validationError(
  result: SdlBridgeValidationResult,
  configPath: string,
): SdlBridgeError {
  const lines = (result.errors ?? []).map((issue) => {
    const file = issue.file ?? configPath;
    const line = issue.line === undefined ? "" : `:${issue.line}`;
    const column =
      issue.line === undefined || issue.column === undefined
        ? ""
        : `:${issue.column}`;
    return `${file}${line}${column}: ${issue.message}`;
  });
  return new SdlBridgeError(
    `sdl-bridge offline validation failed${lines.length === 0 ? "" : `\n${lines.join("\n")}`}`,
    { code: "VALIDATION_ERROR" },
  );
}

function resolveOptions(options: SdlBridgePluginOptions | undefined): ResolvedOptions {
  return {
    ...(options?.configPath === undefined ? {} : { configPath: options.configPath }),
    watchInDev: options?.watchInDev ?? true,
    validateOnBuild: options?.validateOnBuild ?? false,
    logLevel: options?.logLevel ?? "info",
    ...(options?.validate === undefined ? {} : { validate: options.validate }),
    ...(options?.createCoordinator === undefined
      ? {}
      : { createCoordinator: options.createCoordinator }),
  };
}

function defaultCoordinatorFactory(
  context: SdlBridgeCoordinatorFactoryContext,
): SdlBridgeCoordinatorLike {
  return new BridgeCoordinator({
    config: context.loaded.config,
    configPath: context.loaded.configPath,
    configDir: context.loaded.configDir,
    logger: context.logger,
  });
}

/**
 * Owns one dev-session coordinator. `start()` is idempotent; `stop()` waits for
 * an in-flight start, aborts connectors, closes file watchers, and removes the
 * SIGINT/SIGTERM hooks it installed.
 */
class DevWatcher {
  private readonly options: ResolvedOptions;
  private readonly logger: Logger;
  private readonly signalHandlers = new Map<NodeJS.Signals, () => void>();
  private coordinator: SdlBridgeCoordinatorLike | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;

  constructor(options: ResolvedOptions, logger: Logger) {
    this.options = options;
    this.logger = logger;
  }

  async start(): Promise<void> {
    if (this.stopPromise !== undefined) {
      await this.stopPromise;
    }
    if (this.startPromise !== undefined) {
      return this.startPromise;
    }
    const promise = this.startInternal();
    this.startPromise = promise;
    try {
      await promise;
    } catch (error) {
      if (this.startPromise === promise) {
        this.startPromise = undefined;
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== undefined) {
      return this.stopPromise;
    }
    this.stopPromise = (async () => {
      if (this.startPromise !== undefined) {
        await this.startPromise.catch(() => undefined);
      }
      this.unregisterSignalHandlers();
      const coordinator = this.coordinator;
      this.coordinator = undefined;
      this.startPromise = undefined;
      if (coordinator !== undefined) {
        await coordinator.stop();
        this.logger.info("sdl-bridge dev watcher stopped");
      }
    })().finally(() => {
      this.stopPromise = undefined;
    });
    return this.stopPromise;
  }

  private async startInternal(): Promise<void> {
    const loaded = await loadConfig(
      this.options.configPath === undefined
        ? {}
        : { configPath: this.options.configPath },
    );
    const factory = this.options.createCoordinator ?? defaultCoordinatorFactory;
    const coordinator = await factory({ loaded, logger: this.logger });
    this.registerSignalHandlers();
    try {
      await coordinator.start();
    } catch (error) {
      this.unregisterSignalHandlers();
      throw error;
    }
    this.coordinator = coordinator;
    this.logger.info(
      `sdl-bridge dev watcher started for ${Object.keys(loaded.config.sources).join(", ")}`,
    );
  }

  private registerSignalHandlers(): void {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      if (this.signalHandlers.has(signal)) {
        continue;
      }
      const handler = (): void => {
        void this.stop().finally(() => {
          process.off(signal, handler);
          this.signalHandlers.delete(signal);
          // If nothing else listens, restore Node's default terminate behavior.
          if (process.listenerCount(signal) === 0) {
            try {
              process.kill(process.pid, signal);
            } catch {
              // Process is already exiting.
            }
          }
        });
      };
      this.signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }
  }

  private unregisterSignalHandlers(): void {
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers.clear();
  }
}

/**
 * Core unplugin factory. Bundler entrypoints live in `./vite`, `./webpack`,
 * `./rspack`, and `./rollup`.
 */
export const sdlBridge = createUnplugin<
  SdlBridgePluginOptions | undefined,
  false
>((rawOptions, meta) => {
  const options = resolveOptions(rawOptions);
  const logger = createLogger(options.logLevel);
  const devWatcher = new DevWatcher(options, logger);
  let viteCommand: "build" | "serve" | undefined;
  let bundlerWatching = false;

  const stopInBackground = (): void => {
    void devWatcher.stop().catch((error: unknown) => {
      logger.error(`sdl-bridge: failed to stop dev watcher: ${errorMessage(error)}`);
    });
  };

  const runValidation = async (): Promise<void> => {
    const loaded = await loadConfig(
      options.configPath === undefined ? {} : { configPath: options.configPath },
    );
    const validate = options.validate ?? defaultValidate;
    const result = normalizeValidationResult(await validate(loaded, logger));
    if (!result.ok) {
      throw validationError(result, loaded.configPath);
    }
    logger.info(`sdl-bridge: offline validation passed for ${loaded.configPath}`);
  };

  return {
    name: SDL_BRIDGE_PLUGIN_NAME,
    enforce: "pre",

    vite: {
      configResolved(config) {
        viteCommand = config.command;
      },
      async configureServer(server) {
        if (!options.watchInDev) {
          return;
        }
        server.httpServer?.once("close", stopInBackground);
        // Also covers middleware-mode servers where httpServer is null.
        server.watcher.once("close", stopInBackground);
        await devWatcher.start();
      },
    },

    async buildStart() {
      const rollupWatchMode =
        (this as unknown as { meta?: { watchMode?: boolean } }).meta
          ?.watchMode === true;
      const isWatchMode =
        viteCommand === "serve" || bundlerWatching || rollupWatchMode;

      // Dev / watch sessions: configureServer or watch hooks own watcher
      // lifecycle and build validation never runs during dev watch rebuilds.
      if (!isWatchMode && options.validateOnBuild) {
        await runValidation();
      }

      if (options.watchInDev && meta.framework !== "vite" && rollupWatchMode) {
        await devWatcher.start();
      }
    },

    rollup: {
      async closeWatcher() {
        await devWatcher.stop();
      },
    },

    webpack(compiler) {
      if (!options.watchInDev) {
        return;
      }
      const name = SDL_BRIDGE_PLUGIN_NAME;
      compiler.hooks.watchRun.tapPromise(name, async () => {
        bundlerWatching = true;
        await devWatcher.start();
      });
      compiler.hooks.shutdown.tapPromise(name, async () => {
        await devWatcher.stop();
      });
      compiler.hooks.watchClose.tap(name, () => {
        stopInBackground();
      });
    },

    rspack(compiler) {
      if (!options.watchInDev) {
        return;
      }
      const name = SDL_BRIDGE_PLUGIN_NAME;
      compiler.hooks.watchRun.tapPromise(name, async () => {
        bundlerWatching = true;
        await devWatcher.start();
      });
      compiler.hooks.shutdown.tapPromise(name, async () => {
        await devWatcher.stop();
      });
      compiler.hooks.watchClose.tap(name, () => {
        stopInBackground();
      });
    },
  };
});

export default sdlBridge;
