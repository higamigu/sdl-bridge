import { promises as fs } from "node:fs";
import * as path from "node:path";
import { watch, type FSWatcher } from "chokidar";
import type { Logger } from "../logger.js";

export const DEFAULT_DOCUMENT_DEBOUNCE_MS = 200;

const GLOB_MAGIC = /[*?[\]{}()!+]/;

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Turn a glob pattern into the deepest static directory worth watching.
 * `src/**\/*.ts` -> `<configDir>/src`, `src/query.ts` -> `<configDir>/src`.
 */
function watchRoot(pattern: string, configDir: string): string | null {
  const normalized = pattern.replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("!")) {
    return null;
  }
  const magicIndex = normalized.search(GLOB_MAGIC);
  const staticPart = magicIndex === -1 ? normalized : normalized.slice(0, magicIndex);
  const slashIndex = staticPart.lastIndexOf("/");
  const base = slashIndex === -1 ? "." : staticPart.slice(0, slashIndex) || "/";
  return path.resolve(configDir, base);
}

export interface DocumentWatcherOptions {
  configDir: string;
  /** Document globs from the source config. */
  patterns: readonly string[];
  /**
   * Literal file paths (config-dir-relative or absolute). Unlike `patterns`,
   * these never go through `watchRoot` glob-magic truncation.
   */
  files?: readonly string[];
  /** Absolute paths that must not trigger a regeneration (generated outputs). */
  ignorePaths?: readonly string[];
  /** Same, for generated files that only a rule identifies. */
  isIgnored?: (absolutePath: string) => boolean;
  debounceMs?: number;
  logger?: Logger;
  onChange: () => void | Promise<void>;
}

/**
 * Watches a source's document directories and invokes `onChange` after edits.
 *
 * Chokidar 4 does not expand globs, so each pattern is reduced to its static
 * directory root. The callback is safe to fire for unrelated files because the
 * runner's `inputsHash` short-circuits when no tracked document changed.
 */
export class DocumentWatcher {
  private readonly options: DocumentWatcherOptions;
  private readonly configDir: string;
  private readonly debounceMs: number;
  private readonly ignorePaths: Set<string>;
  private readonly literalFiles: Set<string>;
  private readonly patternRoots: string[] = [];
  private watcher: FSWatcher | undefined;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private changeChain: Promise<void> = Promise.resolve();

  constructor(options: DocumentWatcherOptions) {
    this.options = options;
    this.configDir = path.resolve(options.configDir);
    this.debounceMs = options.debounceMs ?? DEFAULT_DOCUMENT_DEBOUNCE_MS;
    this.ignorePaths = new Set(
      (options.ignorePaths ?? []).map((entry) => path.resolve(entry)),
    );
    this.literalFiles = new Set(
      (options.files ?? []).map((file) => path.resolve(this.configDir, file)),
    );
  }

  async start(): Promise<void> {
    if (this.watcher !== undefined) {
      return;
    }

    const roots = new Set<string>();
    this.patternRoots.length = 0;
    for (const pattern of this.options.patterns) {
      const root = watchRoot(pattern, this.configDir);
      if (root !== null) {
        roots.add(root);
        this.patternRoots.push(root);
      }
    }
    // Literal files are watched at their exact directory: a parent path may
    // contain glob magic (e.g. `work (2026)`), which watchRoot would truncate.
    for (const file of this.literalFiles) {
      roots.add(path.dirname(file));
    }

    const existing: string[] = [];
    for (const root of roots) {
      try {
        const stats = await fs.stat(root);
        if (stats.isDirectory()) {
          existing.push(root);
        }
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          throw error;
        }
      }
    }

    if (existing.length === 0) {
      this.options.logger?.debug(
        "sdl-bridge document watcher: no existing document directories to watch",
      );
      return;
    }

    this.running = true;
    const watcher = watch(existing, {
      ignoreInitial: true,
      persistent: true,
      ignored: (candidate) => this.isIgnored(candidate),
    });
    this.watcher = watcher;

    const onDocumentEvent = (candidate: string): void => {
      if (this.isRelevant(candidate)) {
        this.schedule();
      }
    };
    watcher.on("add", onDocumentEvent);
    watcher.on("change", onDocumentEvent);
    watcher.on("unlink", onDocumentEvent);
    watcher.on("error", (error: unknown) => {
      this.options.logger?.warn(
        `sdl-bridge document watcher: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

    await new Promise<void>((resolve) => {
      watcher.once("ready", () => resolve());
    });

    if (!this.running) {
      await watcher.close().catch(() => undefined);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const watcher = this.watcher;
    this.watcher = undefined;
    await watcher?.close();
    await this.changeChain.catch(() => undefined);
  }

  /**
   * A change matters when it hits a literal file or a file under one of the
   * pattern-derived roots. Chokidar only emits paths inside the watched roots,
   * so this keeps existing glob behavior while recognizing literal files.
   */
  private isRelevant(candidate: string): boolean {
    const absolute = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(this.configDir, candidate);
    if (this.literalFiles.has(absolute)) {
      return true;
    }
    return this.patternRoots.some(
      (root) => absolute === root || absolute.startsWith(`${root}${path.sep}`),
    );
  }

  private isIgnored(candidate: string): boolean {
    const absolute = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(this.configDir, candidate);
    if (this.ignorePaths.has(absolute) || this.options.isIgnored?.(absolute) === true) {
      return true;
    }
    const relative = path.relative(this.configDir, absolute);
    if (relative.length === 0) {
      return false;
    }
    const segments = relative.split(path.sep);
    return (
      segments.includes("node_modules") ||
      segments.includes(".git") ||
      segments.includes("dist")
    );
  }

  private schedule(): void {
    if (!this.running) {
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.enqueue();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private enqueue(): void {
    this.changeChain = this.changeChain.then(async () => {
      if (!this.running) {
        return;
      }
      try {
        await this.options.onChange();
      } catch (error) {
        this.options.logger?.warn(
          `sdl-bridge document watcher: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }
}
