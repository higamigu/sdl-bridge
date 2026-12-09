import * as path from "node:path";
import { atomicWriteJson, readFileIfExists } from "./atomic-fs.js";
import { LockfileError } from "./errors.js";
import { isSha256Hex } from "./hash.js";

export const LOCKFILE_VERSION = 1;
export const DEFAULT_LOCKFILE_NAME = ".sdl-bridge.lock.json";

export interface LockfileSourceEntry {
  sdlHash: string;
  sdlPath: string;
  updatedAt: string;
  artifacts: Record<string, string>;
}

export interface Lockfile {
  lockfileVersion: 1;
  sources: Record<string, LockfileSourceEntry>;
}

export interface LockfileSourceUpdate {
  sdlHash: string;
  sdlPath: string;
  updatedAt?: string;
  artifacts?: Record<string, string>;
}

export interface LockfileManagerOptions {
  /** Absolute or relative path to the lockfile. */
  lockfilePath: string;
  /** Directory lockfile paths are stored relative to. */
  configDir: string;
}

export function emptyLockfile(): Lockfile {
  return { lockfileVersion: LOCKFILE_VERSION, sources: {} };
}

/** Convert any platform path separators to POSIX separators. */
export function normalizeToPosix(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPosixRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:\//.test(value) &&
    !value.includes("\\")
  );
}

function assertValidEntry(
  sourceName: string,
  value: unknown,
  lockfilePath: string,
): asserts value is LockfileSourceEntry {
  if (!isRecord(value)) {
    throw new LockfileError(
      `Invalid lockfile ${lockfilePath}: sources.${sourceName} must be an object`,
    );
  }
  if (!isSha256Hex(value.sdlHash)) {
    throw new LockfileError(
      `Invalid lockfile ${lockfilePath}: sources.${sourceName}.sdlHash must be a lowercase SHA-256`,
    );
  }
  if (!isPosixRelativePath(value.sdlPath)) {
    throw new LockfileError(
      `Invalid lockfile ${lockfilePath}: sources.${sourceName}.sdlPath must be a POSIX relative path`,
    );
  }
  if (typeof value.updatedAt !== "string" || Number.isNaN(Date.parse(value.updatedAt))) {
    throw new LockfileError(
      `Invalid lockfile ${lockfilePath}: sources.${sourceName}.updatedAt must be an ISO-8601 date-time`,
    );
  }
  if (!isRecord(value.artifacts)) {
    throw new LockfileError(
      `Invalid lockfile ${lockfilePath}: sources.${sourceName}.artifacts must be an object`,
    );
  }
  for (const [artifactPath, artifactHash] of Object.entries(value.artifacts)) {
    if (!isPosixRelativePath(artifactPath)) {
      throw new LockfileError(
        `Invalid lockfile ${lockfilePath}: artifact path ${JSON.stringify(artifactPath)} must be a POSIX relative path`,
      );
    }
    if (!isSha256Hex(artifactHash)) {
      throw new LockfileError(
        `Invalid lockfile ${lockfilePath}: artifact ${artifactPath} must have a lowercase SHA-256 hash`,
      );
    }
  }
}

/** Validate unknown parsed JSON as a v1 lockfile. */
export function parseLockfile(value: unknown, lockfilePath = "<memory>"): Lockfile {
  if (!isRecord(value)) {
    throw new LockfileError(`Invalid lockfile ${lockfilePath}: expected a JSON object`);
  }
  if (value.lockfileVersion !== LOCKFILE_VERSION) {
    throw new LockfileError(
      `Invalid lockfile ${lockfilePath}: unsupported lockfileVersion ${String(value.lockfileVersion)}`,
    );
  }
  if (!isRecord(value.sources)) {
    throw new LockfileError(`Invalid lockfile ${lockfilePath}: sources must be an object`);
  }

  const sources: Record<string, LockfileSourceEntry> = {};
  for (const [sourceName, entry] of Object.entries(value.sources)) {
    if (sourceName.length === 0) {
      throw new LockfileError(`Invalid lockfile ${lockfilePath}: source names must not be empty`);
    }
    assertValidEntry(sourceName, entry, lockfilePath);
    sources[sourceName] = {
      sdlHash: entry.sdlHash,
      sdlPath: entry.sdlPath,
      updatedAt: entry.updatedAt,
      artifacts: { ...entry.artifacts },
    };
  }
  return { lockfileVersion: LOCKFILE_VERSION, sources };
}

/** Read and validate a lockfile. A missing file yields an empty v1 lockfile. */
export async function readLockfile(lockfilePath: string): Promise<Lockfile> {
  const raw = await readFileIfExists(lockfilePath);
  if (raw === null) {
    return emptyLockfile();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new LockfileError(`Invalid lockfile ${lockfilePath}: not valid JSON`, {
      cause: error,
    });
  }
  return parseLockfile(parsed, lockfilePath);
}

/** Atomically write a lockfile. */
export async function writeLockfile(
  lockfilePath: string,
  lockfile: Lockfile,
): Promise<void> {
  const validated = parseLockfile(lockfile, lockfilePath);
  await atomicWriteJson(lockfilePath, validated);
}

/** Resolve a path against the config directory when it is not absolute. */
export function resolveAgainstConfigDir(configDir: string, filePath: string): string {
  return path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(configDir, filePath);
}

/**
 * Convert an absolute (or config-dir-relative) file path into a
 * POSIX-normalized path relative to the config directory.
 */
export function toPosixRelative(configDir: string, targetPath: string): string {
  const from = path.resolve(configDir);
  const target = resolveAgainstConfigDir(configDir, targetPath);
  const relative = path.relative(from, target);
  if (relative.length === 0) {
    throw new LockfileError(
      `Cannot store lockfile path for ${targetPath}: it resolves to the config directory itself`,
    );
  }
  const posix = normalizeToPosix(relative);
  if (path.isAbsolute(relative) || /^[A-Za-z]:\//.test(posix)) {
    throw new LockfileError(
      `Cannot store lockfile path for ${targetPath}: path is not relative to the config directory`,
    );
  }
  return posix;
}

/** Resolve a POSIX lockfile path back into an absolute filesystem path. */
export function resolveLockfilePath(configDir: string, lockfilePath: string): string {
  return path.resolve(configDir, lockfilePath);
}

/**
 * Serializes read-modify-write lockfile updates from all sources through one
 * in-process mutex. Parallel sources therefore never clobber one another.
 */
export class LockfileManager {
  readonly lockfilePath: string;
  readonly configDir: string;
  private tail: Promise<void> = Promise.resolve();

  constructor(options: LockfileManagerOptions) {
    this.lockfilePath = resolveAgainstConfigDir(options.configDir, options.lockfilePath);
    this.configDir = path.resolve(options.configDir);
  }

  async read(): Promise<Lockfile> {
    return readLockfile(this.lockfilePath);
  }

  async getSource(sourceName: string): Promise<LockfileSourceEntry | undefined> {
    const lockfile = await this.read();
    return lockfile.sources[sourceName];
  }

  /** Run `fn` while holding the coordinator lockfile mutex. */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async updateSource(
    sourceName: string,
    update: LockfileSourceUpdate,
  ): Promise<Lockfile> {
    return this.withLock(async () => {
      const lockfile = await this.read();
      const entry: LockfileSourceEntry = {
        sdlHash: update.sdlHash,
        sdlPath: toPosixRelative(this.configDir, update.sdlPath),
        updatedAt: update.updatedAt ?? new Date().toISOString(),
        artifacts: Object.fromEntries(
          Object.entries(update.artifacts ?? {}).map(([artifactPath, hash]) => [
            toPosixRelative(this.configDir, artifactPath),
            hash,
          ]),
        ),
      };
      assertValidEntry(sourceName, entry, this.lockfilePath);
      lockfile.sources[sourceName] = entry;
      await writeLockfile(this.lockfilePath, lockfile);
      return lockfile;
    });
  }

  async removeSource(sourceName: string): Promise<Lockfile> {
    return this.withLock(async () => {
      const lockfile = await this.read();
      delete lockfile.sources[sourceName];
      await writeLockfile(this.lockfilePath, lockfile);
      return lockfile;
    });
  }
}
