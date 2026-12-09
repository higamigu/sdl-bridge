import { spawn } from "node:child_process";
import * as path from "node:path";
import { watch, type FSWatcher } from "chokidar";
import { ConnectorError } from "../errors.js";
import { hashBytes } from "../hash.js";
import type { Logger } from "../logger.js";
import type { SchemaPayload, SchemaUpdateReason } from "./http.js";

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_COMMAND_DEBOUNCE_MS = 200;

export interface CommandRunOptions {
  /** Shell command whose stdout is captured as canonical SDL bytes. */
  cmd: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CommandRunResult {
  bytes: Uint8Array;
  hash: string;
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

/** Run a command once and capture stdout as raw UTF-8 SDL bytes. */
export function runCommand(options: CommandRunOptions): Promise<CommandRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  return new Promise<CommandRunResult>((resolve, reject) => {
    const child = spawn(options.cmd, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    const finish = (error: Error | null, exitCode = 0): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error !== null) {
        reject(error);
        return;
      }
      const stdout = Buffer.concat(stdoutChunks);
      resolve({
        bytes: new Uint8Array(stdout),
        hash: hashBytes(stdout),
        stdout,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", (error: Error) => {
      finish(
        new ConnectorError(`Failed to run command ${JSON.stringify(options.cmd)}: ${error.message}`, {
          cause: error,
        }),
      );
    });
    child.on("close", (code, signal) => {
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (timedOut) {
        finish(
          new ConnectorError(
            `Command timed out after ${timeoutMs}ms: ${options.cmd}`,
          ),
        );
        return;
      }
      if (code !== 0) {
        finish(
          new ConnectorError(
            `Command exited with code ${String(code)}${signal ? ` (${signal})` : ""}: ${options.cmd}${stderr ? `\n${stderr.slice(0, 500)}` : ""}`,
          ),
        );
        return;
      }
      finish(null, code ?? 0);
    });
  });
}

export interface CommandConnectorOptions {
  cmd: string;
  /** Directory the command runs in. Default: process.cwd(). */
  cwd?: string;
  /** Literal local paths to watch for re-runs during `watch`. */
  watchPaths?: string[];
  timeoutMs?: number;
  debounceMs?: number;
  logger?: Logger;
  onSchema: (
    payload: SchemaPayload,
    reason: Extract<SchemaUpdateReason, "initial" | "event">,
  ) => void | Promise<void>;
  onError?: (error: Error) => void;
}

export class CommandConnector {
  private readonly options: CommandConnectorOptions;
  private readonly cwd: string;
  private readonly timeoutMs: number;
  private readonly debounceMs: number;
  private watcher: FSWatcher | undefined;
  private abortController: AbortController | undefined;
  private running = false;
  private rerunRequested = false;
  private inFlight: Promise<void> | undefined;

  constructor(options: CommandConnectorOptions) {
    this.options = options;
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_COMMAND_DEBOUNCE_MS;
  }

  async runOnce(): Promise<SchemaPayload> {
    const result = await runCommand({
      cmd: this.options.cmd,
      cwd: this.cwd,
      timeoutMs: this.timeoutMs,
    });
    return { bytes: result.bytes, hash: result.hash };
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.abortController = new AbortController();

    await this.execute("initial");

    if (!this.running) {
      return;
    }

    const watchPaths = this.options.watchPaths ?? [];
    if (watchPaths.length === 0) {
      return;
    }

    const absolutePaths = watchPaths.map((watchPath) =>
      path.isAbsolute(watchPath) ? watchPath : path.resolve(this.cwd, watchPath),
    );
    const watcher = watch(absolutePaths, {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: this.debounceMs,
        pollInterval: Math.max(10, Math.min(100, Math.floor(this.debounceMs / 4))),
      },
    });
    this.watcher = watcher;
    watcher.on("add", () => this.scheduleRerun());
    watcher.on("change", () => this.scheduleRerun());
    watcher.on("error", (error: unknown) => this.reportError(error));
    await new Promise<void>((resolve) => {
      watcher.once("ready", () => resolve());
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    const watcher = this.watcher;
    this.watcher = undefined;
    await watcher?.close();
    await this.inFlight?.catch(() => undefined);
  }

  private scheduleRerun(): void {
    if (!this.running) {
      return;
    }
    if (this.inFlight !== undefined) {
      this.rerunRequested = true;
      return;
    }
    this.inFlight = this.execute("event").finally(() => {
      this.inFlight = undefined;
      if (this.rerunRequested && this.running) {
        this.rerunRequested = false;
        this.scheduleRerun();
      }
    });
  }

  private async execute(
    reason: Extract<SchemaUpdateReason, "initial" | "event">,
  ): Promise<void> {
    try {
      const result = await runCommand({
        cmd: this.options.cmd,
        cwd: this.cwd,
        timeoutMs: this.timeoutMs,
        signal: this.abortController?.signal,
      });
      if (!this.running) {
        return;
      }
      await this.options.onSchema(
        { bytes: result.bytes, hash: result.hash },
        reason,
      );
    } catch (error) {
      if (this.running) {
        this.reportError(error);
      }
    }
  }

  private reportError(error: unknown): void {
    const resolved = error instanceof Error ? error : new Error(String(error));
    this.options.logger?.warn(`sdl-bridge command connector: ${resolved.message}`);
    try {
      this.options.onError?.(resolved);
    } catch {
      // Listener failures must not break the watcher.
    }
  }
}
