import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { watch, type FSWatcher } from "chokidar";
import { hashBytes, normalizeLocalSdl } from "../hash.js";
import type { Logger } from "../logger.js";
import type { SchemaPayload, SchemaUpdateReason } from "./http.js";

export const DEFAULT_FILE_DEBOUNCE_MS = 200;

export interface FileConnectorOptions {
  /** Absolute or config-dir-relative path to the SDL file. */
  path: string;
  /** awaitWriteFinish stability threshold. Default: 200ms. */
  debounceMs?: number;
  logger?: Logger;
  onSchema: (
    payload: SchemaPayload,
    reason: Extract<SchemaUpdateReason, "initial" | "event">,
  ) => void | Promise<void>;
  onError?: (error: Error) => void;
}

/** Read raw SDL bytes and hash them without any re-printing/normalization. */
export async function readSdlFile(filePath: string): Promise<SchemaPayload> {
  const buffer = await readFile(filePath);
  return {
    bytes: new Uint8Array(buffer),
    hash: hashBytes(buffer),
  };
}

export class FileConnector {
  private readonly options: FileConnectorOptions;
  private readonly filePath: string;
  private readonly debounceMs: number;
  private watcher: FSWatcher | undefined;
  private running = false;
  private changeChain: Promise<void> = Promise.resolve();

  constructor(options: FileConnectorOptions) {
    this.options = options;
    this.filePath = path.resolve(options.path);
    this.debounceMs = options.debounceMs ?? DEFAULT_FILE_DEBOUNCE_MS;
  }

  async readOnce(): Promise<SchemaPayload> {
    return normalizeLocalSdl((await readSdlFile(this.filePath)).bytes);
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    let initialHash: string | null = null;

    try {
      const initial = await this.readOnce();
      initialHash = initial.hash;
      await this.options.onSchema(initial, "initial");
    } catch (error) {
      this.reportError(error);
    }

    if (!this.running) {
      return;
    }

    const watcher = watch(this.filePath, {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: this.debounceMs,
        pollInterval: Math.max(10, Math.min(100, Math.floor(this.debounceMs / 4))),
      },
    });
    this.watcher = watcher;
    watcher.on("add", () => this.scheduleChange());
    watcher.on("change", () => this.scheduleChange());
    watcher.on("error", (error: unknown) => this.reportError(error));

    await new Promise<void>((resolve) => {
      watcher.once("ready", () => resolve());
    });

    const watcherClosed = !this.running;
    if (watcherClosed) {
      return;
    }

    // Close the race between the initial read and the watcher becoming ready.
    try {
      const current = await this.readOnce();
      if (current.hash !== initialHash) {
        await this.options.onSchema(current, "event");
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    const watcher = this.watcher;
    this.watcher = undefined;
    await watcher?.close();
    await this.changeChain;
  }

  private scheduleChange(): void {
    if (!this.running) {
      return;
    }
    this.changeChain = this.changeChain.then(async () => {
      if (!this.running) {
        return;
      }
      try {
        const payload = await this.readOnce();
        await this.options.onSchema(payload, "event");
      } catch (error) {
        this.reportError(error);
      }
    });
  }

  private reportError(error: unknown): void {
    const resolved = error instanceof Error ? error : new Error(String(error));
    this.options.logger?.warn(
      `sdl-bridge file connector (${this.filePath}): ${resolved.message}`,
    );
    try {
      this.options.onError?.(resolved);
    } catch {
      // Listener failures must not break the watcher.
    }
  }
}
