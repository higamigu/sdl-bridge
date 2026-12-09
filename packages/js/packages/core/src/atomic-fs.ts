import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { rename as renameFile } from "node:fs/promises";

export interface AtomicWriteOptions {
  /** File mode used when creating the temp file. Defaults to 0o666. */
  mode?: number;
  /** Extra rename attempts after the first failure. Defaults to 5. */
  maxRetries?: number;
  /** Delay between EPERM/EBUSY retries in milliseconds. Defaults to 10. */
  retryDelayMs?: number;
  /** Injectable rename implementation, primarily for tests. */
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  /** Injectable sleep implementation, primarily for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY"]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Write a file atomically: write to a unique sibling temp file, then rename it
 * over the destination in the same directory. `rename` is atomic on POSIX and
 * best-effort atomic on Windows; EPERM/EBUSY are retried briefly for Windows
 * virus scanners/file watchers that transiently lock the destination.
 */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array | ArrayBuffer,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const directory = path.dirname(resolvedPath);
  const baseName = path.basename(resolvedPath);
  const tempPath = path.join(
    directory,
    `.${baseName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const rename = options.rename ?? renameFile;
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 10;

  await fs.mkdir(directory, { recursive: true });

  const handle = await fs.open(tempPath, "w", options.mode ?? 0o666);
  try {
    if (typeof data === "string") {
      await handle.writeFile(Buffer.from(data, "utf8"));
    } else if (data instanceof ArrayBuffer) {
      await handle.writeFile(Buffer.from(data));
    } else {
      await handle.writeFile(data);
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await handle.close();

  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tempPath, resolvedPath);
      return;
    } catch (error) {
      const code = errorCode(error);
      const canRetry =
        code !== undefined && RETRYABLE_RENAME_CODES.has(code) && attempt < maxRetries;
      if (!canRetry) {
        await fs.unlink(tempPath).catch(() => undefined);
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

/** Atomically write pretty-printed JSON with a trailing newline. */
export async function atomicWriteJson(
  filePath: string,
  value: unknown,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

/** Read a file, returning null when it does not exist. */
export async function readFileIfExists(filePath: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
