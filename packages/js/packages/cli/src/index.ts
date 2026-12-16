#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Command, CommanderError, Option } from "commander";
import {
  BridgeCoordinator,
  ConfigError,
  LOG_LEVELS,
  check,
  createLogger,
  failureReport,
  loadConfig,
  validate,
  type LoadedConfig,
  type LogLevel,
  type LogSink,
  type Logger,
  type SourceSyncResult,
  type StalePolicy,
} from "@sdl-bridge/core";
import { formatReport, OUTPUT_FORMATS, type OutputFormat } from "./formatters.js";

const VERSION = "0.2.2-rc.1";

export interface CliIO {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Test hook: abort a running `watch` command. */
  signal?: AbortSignal;
}

interface CommonOptions {
  config?: string;
  source?: string[];
  logLevel?: string;
}

interface SyncCommandOptions extends CommonOptions {
  ci?: boolean;
  force?: boolean;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function logLevelOption(): Option {
  return new Option("--log-level <level>", "log verbosity")
    .choices([...LOG_LEVELS])
    .default("info");
}

function formatOption(): Option {
  return new Option("--format <format>", "output format")
    .choices([...OUTPUT_FORMATS])
    .default("text");
}

function resolveFormat(value: string | undefined): OutputFormat {
  return value === "json" || value === "github" ? value : "text";
}

function createCliLogger(io: CliIO, level: string | undefined): Logger {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const sink: LogSink = {
    log: (message) => stdout(`${message}\n`),
    warn: (message) => stderr(`${message}\n`),
    error: (message) => stderr(`${message}\n`),
  };
  return createLogger((level ?? "info") as LogLevel, sink);
}

function describeResult(result: NonNullable<SourceSyncResult["result"]>): string {
  switch (result.status) {
    case "written":
      return `wrote ${result.sdlPath} (${result.hash.slice(0, 12)})`;
    case "unchanged":
      return `up to date (${result.hash.slice(0, 12)})`;
    case "coalesced":
      return "coalesced";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadAndCreate(
  options: CommonOptions,
  logger: Logger,
): Promise<{ loaded: LoadedConfig; coordinator: BridgeCoordinator }> {
  const loaded = await loadConfig({
    ...(options.config === undefined ? {} : { configPath: options.config }),
  });
  const coordinator = new BridgeCoordinator({
    config: loaded.config,
    configPath: loaded.configPath,
    configDir: loaded.configDir,
    logger,
    ...(options.source === undefined || options.source.length === 0
      ? {}
      : { sourceNames: options.source }),
  });
  return { loaded, coordinator };
}

async function waitForShutdown(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function runWatchCommand(
  options: CommonOptions,
  io: CliIO = {},
): Promise<number> {
  const logger = createCliLogger(io, options.logLevel);
  try {
    const { loaded, coordinator } = await loadAndCreate(options, logger);
    await coordinator.start();
    const names =
      options.source === undefined || options.source.length === 0
        ? Object.keys(loaded.config.sources)
        : options.source;
    logger.info(`sdl-bridge watch: ${names.join(", ")}`);
    await waitForShutdown(io.signal);
    await coordinator.stop();
    logger.info("sdl-bridge watch stopped");
    return 0;
  } catch (error) {
    logger.error(`sdl-bridge watch: ${errorMessage(error)}`);
    return error instanceof ConfigError ? 5 : 1;
  }
}

export async function runSyncCommand(
  options: SyncCommandOptions,
  io: CliIO = {},
): Promise<number> {
  const logger = createCliLogger(io, options.logLevel);
  try {
    const { coordinator } = await loadAndCreate(options, logger);
    const results = await coordinator.sync({
      ci: options.ci ?? false,
      force: options.force ?? false,
    });
    let failures = 0;
    for (const result of results) {
      if (result.ok && result.result !== undefined) {
        logger.info(`[${result.source}] ${describeResult(result.result)}`);
      } else {
        failures += 1;
        logger.error(
          `[${result.source}] ${result.error === undefined ? "sync failed" : result.error.message}`,
        );
      }
    }
    return failures === 0 ? 0 : 1;
  } catch (error) {
    logger.error(`sdl-bridge sync: ${errorMessage(error)}`);
    return error instanceof ConfigError ? 5 : 1;
  }
}

export interface ValidateCommandOptions extends CommonOptions {
  format?: string;
}

export interface CheckCommandOptions extends ValidateCommandOptions {
  ci?: boolean;
  stalePolicy?: string;
  tamperCheck?: boolean;
  artifacts?: boolean;
  /** Explicit shorthand for `--stale-policy off`. */
  offline?: boolean;
}

function writeFormattedReport(
  report: Parameters<typeof formatReport>[0],
  format: OutputFormat,
  io: CliIO,
): void {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  stdout(formatReport(report, format));
}

export async function runValidateCommand(
  options: ValidateCommandOptions,
  io: CliIO = {},
): Promise<number> {
  const format = resolveFormat(options.format);
  let loaded: LoadedConfig;
  try {
    loaded = await loadConfig({
      ...(options.config === undefined ? {} : { configPath: options.config }),
    });
  } catch (error) {
    const report = failureReport(errorMessage(error));
    writeFormattedReport(report, format, io);
    return report.exitCode;
  }

  try {
    const report = await validate(loaded.config, {
      configPath: loaded.configPath,
      configDir: loaded.configDir,
      ...(options.source === undefined || options.source.length === 0
        ? {}
        : { sourceNames: options.source }),
    });
    writeFormattedReport(report, format, io);
    return report.exitCode;
  } catch (error) {
    const report = failureReport(errorMessage(error), { code: "RUNTIME_ERROR" });
    writeFormattedReport(report, format, io);
    return report.exitCode;
  }
}

export async function runCheckCommand(
  options: CheckCommandOptions,
  io: CliIO = {},
): Promise<number> {
  const format = resolveFormat(options.format);
  if (
    options.offline === true &&
    options.stalePolicy !== undefined &&
    options.stalePolicy !== "off"
  ) {
    const report = failureReport(
      `--offline is shorthand for --stale-policy off and cannot be combined ` +
        `with --stale-policy ${options.stalePolicy}.`,
      { code: "CONFIG_ERROR" },
    );
    writeFormattedReport(report, format, io);
    return report.exitCode;
  }
  const stalePolicy = options.offline === true ? "off" : options.stalePolicy;

  let loaded: LoadedConfig;
  try {
    loaded = await loadConfig({
      ...(options.config === undefined ? {} : { configPath: options.config }),
    });
  } catch (error) {
    const report = failureReport(errorMessage(error));
    writeFormattedReport(report, format, io);
    return report.exitCode;
  }

  try {
    const logger = createCliLogger(
      io,
      format === "text" ? options.logLevel : "silent",
    );
    const report = await check({
      config: loaded.config,
      configPath: loaded.configPath,
      configDir: loaded.configDir,
      ci: options.ci ?? false,
      ...(stalePolicy === undefined
        ? {}
        : { stalePolicy: stalePolicy as StalePolicy }),
      ...(options.tamperCheck === false ? { tamperCheck: false } : {}),
      ...(options.artifacts === true ? { artifacts: true } : {}),
      ...(options.source === undefined || options.source.length === 0
        ? {}
        : { sourceNames: options.source }),
      logger,
    });
    writeFormattedReport(report, format, io);
    return report.exitCode;
  } catch (error) {
    const report = failureReport(errorMessage(error), { code: "RUNTIME_ERROR" });
    writeFormattedReport(report, format, io);
    return report.exitCode;
  }
}

/** Parse argv and run the requested command. Returns the process exit code. */
export async function runCli(argv: string[], io: CliIO = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const program = new Command();
  program
    .name("sdl-bridge")
    .description("Synchronize GraphQL SDL from dev sources into frontend artifacts")
    .version(VERSION)
    .showHelpAfterError();
  program.exitOverride();
  program.configureOutput({ writeOut: stdout, writeErr: stderr });

  let exitCode = 0;

  program
    .command("watch")
    .description("Watch all configured sources until interrupted")
    .option("--config <path>", "path to sdl-bridge.config.{ts,mts,mjs,js,json}")
    .option("--source <name>", "only watch a named source (repeatable)", collect, [])
    .addOption(logLevelOption())
    .action(async (options: CommonOptions) => {
      exitCode = await runWatchCommand(options, io);
    });

  program
    .command("sync")
    .description("Pull schemas once and generate configured artifacts")
    .option("--config <path>", "path to sdl-bridge.config.{ts,mts,mjs,js,json}")
    .option("--source <name>", "only sync a named source (repeatable)", collect, [])
    .option("--ci", "use ciSource when configured")
    .option("--force", "bypass the hash/artifact short-circuit")
    .addOption(logLevelOption())
    .action(async (options: SyncCommandOptions) => {
      exitCode = await runSyncCommand(options, io);
    });

  program
    .command("validate")
    .description("Validate frontend GraphQL operations against local SDL offline")
    .option("--config <path>", "path to sdl-bridge.config.{ts,mts,mjs,js,json}")
    .option("--source <name>", "only validate a named source (repeatable)", collect, [])
    .addOption(formatOption())
    .addOption(logLevelOption())
    .action(async (options: ValidateCommandOptions) => {
      exitCode = await runValidateCommand(options, io);
    });

  program
    .command("check")
    .description("Run offline validation, tamper checks, and the stale-schema policy")
    .option("--config <path>", "path to sdl-bridge.config.{ts,mts,mjs,js,json}")
    .option("--source <name>", "only check a named source (repeatable)", collect, [])
    .option("--ci", "use ciSource when configured")
    .addOption(
      new Option("--stale-policy <mode>", "staleness policy").choices([
        "off",
        "warn",
        "if-reachable",
        "strict",
      ]),
    )
    .option(
      "--offline",
      "skip the live source probe (shorthand for --stale-policy off)",
    )
    .option("--no-tamper-check", "skip verification of tracked artifacts")
    .option(
      "--artifacts",
      "verify codegen outputs are fresh by generating in memory",
    )
    .addOption(formatOption())
    .addOption(logLevelOption())
    .action(async (options: CheckCommandOptions) => {
      exitCode = await runCheckCommand(options, io);
    });

  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      if (
        error.code === "commander.helpDisplayed" ||
        error.code === "commander.version" ||
        error.exitCode === 0
      ) {
        return 0;
      }
      return error.exitCode;
    }
    stderr(`${errorMessage(error)}\n`);
    return 1;
  }
  return exitCode;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  void runCli(argv).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${errorMessage(error)}\n`);
      process.exitCode = 1;
    },
  );
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main();
}
