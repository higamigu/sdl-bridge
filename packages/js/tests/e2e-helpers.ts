import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fs, readdirSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);
export const JS_ROOT = path.join(REPO_ROOT, "packages/js");
export const CORE_DIR = path.join(JS_ROOT, "packages/core");
export const CORE_NODE_MODULES = path.join(CORE_DIR, "node_modules");
export const CLI_PATH = path.join(JS_ROOT, "packages/cli/dist/index.js");
export const PYTHON_BIN =
  process.env.SDL_BRIDGE_PYTHON ??
  path.join(
    REPO_ROOT,
    "packages/python/.venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );

const PYTHON_CLI = ["-m", "sdl_bridge.cli"] as const;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; message?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 25;
  const start = Date.now();
  for (;;) {
    if (await condition()) {
      return;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error(options.message ?? `Timed out after ${timeoutMs}ms`);
    }
    await sleep(intervalMs);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

// ---------------------------------------------------------------------------
// Temporary directories / fixture files
// ---------------------------------------------------------------------------

export async function createTempDirectory(prefix = "sdl-bridge-e2e-"): Promise<string> {
  const base = os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  return fs.mkdtemp(path.join(base, prefix));
}

export async function copyDirectory(source: string, destination: string): Promise<void> {
  await fs.cp(source, destination, { recursive: true });
}

export async function writeFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const absolutePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content, "utf8");
  return absolutePath;
}

/** Link the workspace core package and its dependency tree into a fixture. */
export async function linkWorkspaceModules(directory: string): Promise<void> {
  const nodeModules = path.join(directory, "node_modules");
  await fs.mkdir(nodeModules, { recursive: true });
  const linkType = process.platform === "win32" ? "junction" : "dir";

  for (const entry of await fs.readdir(CORE_NODE_MODULES)) {
    if (entry === ".bin") {
      continue;
    }
    await fs.symlink(path.join(CORE_NODE_MODULES, entry), path.join(nodeModules, entry), linkType);
  }

  const scope = path.join(nodeModules, "@sdl-bridge");
  await fs.mkdir(scope, { recursive: true });
  await fs.symlink(CORE_DIR, path.join(scope, "core"), linkType);
  await fs.symlink(path.join(JS_ROOT, "packages/cli"), path.join(scope, "cli"), linkType);
}

export async function writeBackendProject(
  directory: string,
  schemaSource: string,
  options: { target?: string; sourceId?: string; extraConfig?: string } = {},
): Promise<void> {
  const target = options.target ?? "app.schema:schema";
  const sourceId = options.sourceId ?? "e2e-backend";
  await writeFile(directory, "app/__init__.py", "");
  await writeFile(directory, "app/schema.py", schemaSource);
  await writeFile(
    directory,
    "pyproject.toml",
    `[project]
name = "sdl-bridge-e2e-backend"
version = "0.1.0"
requires-python = ">=3.10"

[tool.sdl_bridge]
target = "${target}"
adapter = "auto"
source_id = "${sourceId}"
watch_paths = ["app"]
sort_schema = true
${options.extraConfig ?? ""}
`,
  );
}

export interface FrontendSourceOptions {
  name: string;
  url: string;
  ciUrl?: string;
  documents?: string[];
  sdlPath: string;
  codegen?: Record<string, unknown>;
  stalePolicy?: string;
}

/** Write a JSON config that the CLI's config loader accepts without jiti. */
export async function writeFrontendConfig(
  directory: string,
  sources: FrontendSourceOptions[],
  options: { stalePolicy?: string; tamperCheck?: boolean } = {},
): Promise<void> {
  const config = {
    ...(options.stalePolicy === undefined
      ? {}
      : { stalePolicy: options.stalePolicy }),
    ...(options.tamperCheck === undefined
      ? {}
      : { tamperCheck: options.tamperCheck }),
    sources: Object.fromEntries(
      sources.map((source) => [
        source.name,
        {
          source: { type: "http", url: source.url },
          ...(source.ciUrl === undefined
            ? {}
            : { ciSource: { type: "http", url: source.ciUrl } }),
          ...(source.stalePolicy === undefined
            ? {}
            : { stalePolicy: source.stalePolicy }),
          documents: source.documents ?? [],
          outputs: {
            sdl: { path: source.sdlPath },
            ...(source.codegen === undefined
              ? {}
              : { codegen: { generates: source.codegen } }),
          },
        },
      ]),
    ),
  };
  await writeFile(
    directory,
    "sdl-bridge.config.json",
    `${JSON.stringify(config, null, 2)}\n`,
  );
}

// ---------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function resolvedEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return { ...process.env, ...env, PYTHONUNBUFFERED: "1" };
}

function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    if (process.platform === "win32") {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

export class BackgroundProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<ProcessResult>;
  stdout = "";
  stderr = "";
  private exitCode: number | null | undefined;
  private exitSignal: NodeJS.Signals | null = null;

  constructor(child: ChildProcess) {
    this.child = child;
    this.exited = new Promise<ProcessResult>((resolve) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        this.stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        this.stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        this.stderr += `\n${errorMessage(error)}\n`;
      });
      child.once("close", (code, signal) => {
        this.exitCode = code;
        this.exitSignal = signal;
        resolve({ code, signal, stdout: this.stdout, stderr: this.stderr });
      });
    });
  }

  get hasExited(): boolean {
    return this.exitCode !== undefined;
  }

  async stop(timeoutMs = 5_000): Promise<ProcessResult> {
    if (this.hasExited) {
      return this.exited;
    }
    signalProcess(this.child, "SIGTERM");
    const completed = await Promise.race([
      this.exited.then(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    if (!completed) {
      signalProcess(this.child, "SIGKILL");
      await this.exited;
    }
    return this.exited;
  }
}

export function spawnBackground(
  command: string,
  args: string[],
  options: RunOptions = {},
): BackgroundProcess {
  const child = spawn(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: resolvedEnv(options.env),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  return new BackgroundProcess(child);
}

export async function runProcess(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<ProcessResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = spawn(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: resolvedEnv(options.env),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const handle = new BackgroundProcess(child);
  const completed = await Promise.race([
    handle.exited.then(() => true),
    sleep(timeoutMs).then(() => false),
  ]);
  if (!completed) {
    await handle.stop(1_000);
    throw new Error(
      `Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}\n` +
        `stdout:\n${handle.stdout}\nstderr:\n${handle.stderr}`,
    );
  }
  return handle.exited;
}

export async function assertPythonAvailable(): Promise<void> {
  const looksLikePath =
    path.isAbsolute(PYTHON_BIN) ||
    PYTHON_BIN.includes(path.sep) ||
    (path.sep === "\\" && PYTHON_BIN.includes("/"));
  if (looksLikePath && !existsSync(PYTHON_BIN)) {
    throw new Error(
      `E2E Python interpreter not found at ${PYTHON_BIN}.\n` +
        `Create it with:\n` +
        `  cd packages/python && uv venv && uv pip install -e ".[dev]"\n` +
        `Or set SDL_BRIDGE_PYTHON to an interpreter that has sdl-bridge installed.`,
    );
  }
  const result = await runProcess(PYTHON_BIN, ["-c", "import sdl_bridge"], {
    timeoutMs: 15_000,
  });
  if (result.code !== 0) {
    // A bare SDL_BRIDGE_PYTHON command that is not on PATH fails at spawn
    // with ENOENT (null or negative libuv exit code), not with an import error.
    if (
      (result.code === null || result.code < 0) &&
      /ENOENT|not found/i.test(result.stderr)
    ) {
      throw new Error(
        `E2E Python interpreter not found: ${PYTHON_BIN}.\n` +
          `Create it with:\n` +
          `  cd packages/python && uv venv && uv pip install -e ".[dev]"\n` +
          `Or set SDL_BRIDGE_PYTHON to an interpreter that has sdl-bridge installed.\n` +
          `stderr:\n${result.stderr}`,
      );
    }
    throw new Error(
      `E2E Python interpreter ${PYTHON_BIN} cannot import sdl_bridge.\n` +
        `Install it with:\n` +
        `  cd packages/python && uv pip install -e ".[dev]"\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}

export function runPythonCli(
  args: string[],
  options: RunOptions = {},
): Promise<ProcessResult> {
  return runProcess(PYTHON_BIN, [...PYTHON_CLI, ...args], options);
}

export function runJsCli(
  args: string[],
  options: RunOptions = {},
): Promise<ProcessResult> {
  return runProcess(process.execPath, [CLI_PATH, ...args], options);
}

export function spawnJavaScriptCli(
  args: string[],
  options: RunOptions = {},
): BackgroundProcess {
  return spawnBackground(process.execPath, [CLI_PATH, ...args], options);
}

// ---------------------------------------------------------------------------
// Python server lifecycle
// ---------------------------------------------------------------------------

export function spawnPythonServe(
  cwd: string,
  port: number,
  options: { env?: NodeJS.ProcessEnv } = {},
): BackgroundProcess {
  return spawnBackground(
    PYTHON_BIN,
    [...PYTHON_CLI, "serve", "--port", String(port)],
    { cwd, env: options.env },
  );
}

export interface HealthResponse {
  protocolVersion: number;
  sourceId: string;
  status: string;
  hash: string | null;
}

export async function waitForHealth(
  baseUrl: string,
  options: { timeoutMs?: number; server?: BackgroundProcess; requireReady?: boolean } = {},
): Promise<HealthResponse> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  let lastError = "server did not respond";
  try {
    await waitFor(
      async () => {
        if (options.server?.hasExited === true) {
          throw new Error(
            `sdl-bridge serve exited before becoming ready.\n` +
              `stdout:\n${options.server.stdout}\nstderr:\n${options.server.stderr}`,
          );
        }
        try {
          const response = await fetch(`${baseUrl}/v1/health`);
          if (!response.ok) {
            lastError = `HTTP ${response.status}`;
            return false;
          }
          const body = (await response.json()) as HealthResponse;
          if (options.requireReady !== false && body.status !== "ready") {
            lastError = `status ${body.status}`;
            return false;
          }
          return true;
        } catch (error) {
          lastError = errorMessage(error);
          return false;
        }
      },
      {
        timeoutMs,
        message: `sdl-bridge serve at ${baseUrl} did not become ready (${lastError})`,
      },
    );
  } catch (error) {
    if (options.server !== undefined && !options.server.hasExited) {
      await options.server.stop();
    }
    throw error;
  }
  return (await (await fetch(`${baseUrl}/v1/health`)).json()) as HealthResponse;
}

export async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} returned HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} returned HTTP ${response.status}`);
  }
  return response.text();
}

// ---------------------------------------------------------------------------
// Generic HTTP fixture servers (static CI artifacts, request recorders)
// ---------------------------------------------------------------------------

export interface FixtureServer {
  url: string;
  requests: string[];
  close(): Promise<void>;
}

export async function startFixtureServer(
  handler: (
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ) => void,
): Promise<FixtureServer> {
  const requests: string[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((request, response) => {
    requests.push(request.url ?? "/");
    handler(request, response);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startStaticSdlServer(
  getBody: () => string,
): Promise<FixtureServer> {
  return startFixtureServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(getBody());
  });
}

// ---------------------------------------------------------------------------
// SSE client
// ---------------------------------------------------------------------------

export interface SseMessage {
  event: string;
  data: Record<string, unknown>;
}

interface SseWaiter {
  event: string;
  resolve: (message: SseMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function parseSseBlock(block: string): SseMessage | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0 && event === "message") {
    return null;
  }
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(dataLines.join("\n"));
    data =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    data = { raw: dataLines.join("\n") };
  }
  return { event, data };
}

export class SseClient {
  private readonly controller: AbortController;
  private readonly messages: SseMessage[] = [];
  private readonly waiters: SseWaiter[] = [];
  private readonly reading: Promise<void>;
  private failure: Error | undefined;

  private constructor(response: Response, controller: AbortController) {
    this.controller = controller;
    this.reading = this.read(response);
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<SseClient> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        throw new Error(`SSE ${url} returned HTTP ${response.status}`);
      }
      return new SseClient(response, controller);
    } finally {
      clearTimeout(timer);
    }
  }

  private async read(response: Response): Promise<void> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (match === null) {
            break;
          }
          const block = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const message = parseSseBlock(block);
          if (message !== null) {
            this.deliver(message);
          }
        }
      }
    } catch (error) {
      if (!this.controller.signal.aborted) {
        this.failure = error instanceof Error ? error : new Error(String(error));
        for (const waiter of this.waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(this.failure);
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private deliver(message: SseMessage): void {
    const index = this.waiters.findIndex((waiter) => waiter.event === message.event);
    if (index === -1) {
      this.messages.push(message);
      return;
    }
    const waiter = this.waiters.splice(index, 1)[0]!;
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }

  next(event: string, timeoutMs = 15_000): Promise<SseMessage> {
    const index = this.messages.findIndex((message) => message.event === event);
    if (index !== -1) {
      return Promise.resolve(this.messages.splice(index, 1)[0]!);
    }
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    return new Promise<SseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for SSE event "${event}". ` +
              `Buffered events: ${JSON.stringify(this.messages.map((message) => message.event))}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({ event, resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    this.controller.abort();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("SSE client closed"));
    }
    await this.reading;
  }
}

// ---------------------------------------------------------------------------
// Cleanup tracking
// ---------------------------------------------------------------------------

export interface Stoppable {
  stop(): Promise<unknown> | unknown;
}

export class E2EContext {
  private cleanups: Array<() => Promise<void>> = [];

  addCleanup(cleanup: () => Promise<void> | void): void {
    this.cleanups.push(async () => {
      await cleanup();
    });
  }

  track<T extends Stoppable>(resource: T): T {
    this.addCleanup(async () => {
      await resource.stop();
    });
    return resource;
  }

  trackDirectory(directory: string): void {
    this.addCleanup(() => fs.rm(directory, { recursive: true, force: true }));
  }

  async cleanup(): Promise<void> {
    const pending = [...this.cleanups].reverse();
    this.cleanups = [];
    for (const cleanup of pending) {
      try {
        await cleanup();
      } catch {
        // Best-effort cleanup; never mask a test failure.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Build freshness
// ---------------------------------------------------------------------------

function newestSourceMtime(directory: string): number {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtime(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      newest = Math.max(newest, statSync(entryPath).mtimeMs);
    }
  }
  return newest;
}

/**
 * The E2E suite intentionally exercises the built CLI. Build the workspace when
 * `dist` is missing or older than the TypeScript sources.
 */
export async function ensureCliBuilt(): Promise<void> {
  const cliDist = path.join(JS_ROOT, "packages/cli/dist/index.js");
  const coreDist = path.join(JS_ROOT, "packages/core/dist/index.js");
  let needsBuild = true;
  try {
    const distMtime = Math.min(statSync(cliDist).mtimeMs, statSync(coreDist).mtimeMs);
    const sourceMtime = Math.max(
      newestSourceMtime(path.join(JS_ROOT, "packages/core/src")),
      newestSourceMtime(path.join(JS_ROOT, "packages/cli/src")),
    );
    needsBuild = sourceMtime > distMtime;
  } catch {
    needsBuild = true;
  }
  if (!needsBuild) {
    return;
  }
  const result = await runProcess(
    process.platform === "win32" ? "pnpm.cmd" : "pnpm",
    ["build"],
    {
      cwd: JS_ROOT,
      timeoutMs: 120_000,
    },
  );
  if (result.code !== 0) {
    throw new Error(
      `pnpm build failed (exit ${String(result.code)}).\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}
