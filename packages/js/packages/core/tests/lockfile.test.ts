import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOCKFILE_NAME,
  LockfileError,
  LockfileManager,
  emptyLockfile,
  hashBytes,
  normalizeToPosix,
  readLockfile,
  toPosixRelative,
  writeLockfile,
} from "@sdl-bridge/core";
import {
  createTempDir,
  deferred,
  removeTempDir,
  sleep,
} from "../../../test-utils/helpers.js";

const HASH_A = hashBytes("schema a");
const HASH_B = hashBytes("schema b");

describe("lockfile", () => {
  let directory: string;
  let lockfilePath: string;

  beforeEach(async () => {
    directory = await createTempDir();
    lockfilePath = path.join(directory, DEFAULT_LOCKFILE_NAME);
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("treats a missing lockfile as an empty v1 lockfile", async () => {
    expect(await readLockfile(lockfilePath)).toEqual(emptyLockfile());
  });

  it("round-trips a v1 lockfile", async () => {
    const lockfile = {
      lockfileVersion: 1 as const,
      sources: {
        core: {
          sdlHash: HASH_A,
          sdlPath: "src/graphql/core.schema.graphql",
          updatedAt: new Date().toISOString(),
          artifacts: {
            "src/graphql/core.schema.graphql": HASH_A,
          },
        },
      },
    };
    await writeLockfile(lockfilePath, lockfile);
    expect(await readLockfile(lockfilePath)).toEqual(lockfile);
  });

  it("round-trips an optional inputsHash and rejects malformed values", async () => {
    const lockfile = {
      lockfileVersion: 1 as const,
      sources: {
        core: {
          sdlHash: HASH_A,
          sdlPath: "schema.graphql",
          updatedAt: new Date().toISOString(),
          artifacts: {},
          inputsHash: HASH_B,
        },
      },
    };
    await writeLockfile(lockfilePath, lockfile);
    expect(await readLockfile(lockfilePath)).toEqual(lockfile);

    await fs.writeFile(
      lockfilePath,
      JSON.stringify({
        lockfileVersion: 1,
        sources: {
          core: {
            sdlHash: HASH_A,
            sdlPath: "schema.graphql",
            updatedAt: new Date().toISOString(),
            artifacts: {},
            inputsHash: "nope",
          },
        },
      }),
    );
    await expect(readLockfile(lockfilePath)).rejects.toThrow(/inputsHash/);
  });

  it("stores sdlPath and artifact keys as POSIX paths relative to the config dir", async () => {
    const manager = new LockfileManager({ lockfilePath, configDir: directory });
    const absoluteSdlPath = path.join(directory, "src", "graphql", "core.schema.graphql");
    await manager.updateSource("core", {
      sdlHash: HASH_A,
      sdlPath: absoluteSdlPath,
      artifacts: { [absoluteSdlPath]: HASH_A },
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    const lockfile = await readLockfile(lockfilePath);
    const entry = lockfile.sources.core;
    expect(entry).toBeDefined();
    expect(entry?.sdlPath).toBe("src/graphql/core.schema.graphql");
    expect(entry?.artifacts).toEqual({
      "src/graphql/core.schema.graphql": HASH_A,
    });
    expect(entry?.sdlPath.includes("\\")).toBe(false);
    expect(path.isAbsolute(entry?.sdlPath ?? "")).toBe(false);
  });

  it("accepts config-relative input paths", async () => {
    const manager = new LockfileManager({ lockfilePath, configDir: directory });
    await manager.updateSource("core", {
      sdlHash: HASH_A,
      sdlPath: "generated/schema.graphql",
      artifacts: { "generated/schema.graphql": HASH_A },
    });
    const entry = await manager.getSource("core");
    expect(entry?.sdlPath).toBe("generated/schema.graphql");
  });

  it("serializes parallel read-modify-write updates without clobbering", async () => {
    const manager = new LockfileManager({ lockfilePath, configDir: directory });
    await Promise.all(
      Array.from({ length: 12 }, async (_, index) => {
        const sdlPath = path.join(directory, "out", `schema-${index}.graphql`);
        await manager.updateSource(`source-${index}`, {
          sdlHash: index % 2 === 0 ? HASH_A : HASH_B,
          sdlPath,
          artifacts: { [sdlPath]: index % 2 === 0 ? HASH_A : HASH_B },
        });
      }),
    );
    const lockfile = await readLockfile(lockfilePath);
    expect(Object.keys(lockfile.sources)).toHaveLength(12);
    for (let index = 0; index < 12; index += 1) {
      expect(lockfile.sources[`source-${index}`]?.sdlPath).toBe(
        `out/schema-${index}.graphql`,
      );
    }
  });

  it("keeps update order deterministic when jobs are queued", async () => {
    const manager = new LockfileManager({ lockfilePath, configDir: directory });
    const first = manager.updateSource("core", {
      sdlHash: HASH_A,
      sdlPath: "schema.graphql",
    });
    const second = manager.updateSource("core", {
      sdlHash: HASH_B,
      sdlPath: "schema.graphql",
    });
    await Promise.all([first, second]);
    expect((await manager.getSource("core"))?.sdlHash).toBe(HASH_B);
  });

  it("serializes overlapping writes from separate managers (cross-process lock)", async () => {
    const firstWriteStarted = deferred<void>();
    const slowWriter = async (
      filePath: string,
      value: Parameters<typeof writeLockfile>[1],
    ): Promise<void> => {
      firstWriteStarted.resolve();
      await sleep(50);
      await writeLockfile(filePath, value);
    };
    const managerA = new LockfileManager({
      lockfilePath,
      configDir: directory,
      writeLockfile: slowWriter,
      lockRetryMs: 1,
    });
    const managerB = new LockfileManager({
      lockfilePath,
      configDir: directory,
      lockRetryMs: 1,
    });

    const writeA = managerA.updateSource("alpha", {
      sdlHash: HASH_A,
      sdlPath: "out/alpha.graphql",
      artifacts: { "out/alpha.graphql": HASH_A },
    });
    await firstWriteStarted.promise;
    const writeB = managerB.updateSource("beta", {
      sdlHash: HASH_B,
      sdlPath: "out/beta.graphql",
      artifacts: { "out/beta.graphql": HASH_B },
    });

    await Promise.all([writeA, writeB]);
    const lockfile = await readLockfile(lockfilePath);
    expect(Object.keys(lockfile.sources).sort()).toEqual(["alpha", "beta"]);
    expect(lockfile.sources.alpha?.sdlHash).toBe(HASH_A);
    expect(lockfile.sources.beta?.sdlHash).toBe(HASH_B);
    // The advisory lock is released after every update.
    await expect(fs.access(`${lockfilePath}.lock`)).rejects.toBeInstanceOf(Error);
  });

  it("reclaims a stale cross-process lock", async () => {
    const lockPath = `${lockfilePath}.lock`;
    await fs.writeFile(lockPath, JSON.stringify({ pid: 1, token: "stale" }));
    const old = new Date(Date.now() - 5_000);
    await fs.utimes(lockPath, old, old);

    const manager = new LockfileManager({
      lockfilePath,
      configDir: directory,
      lockStaleMs: 100,
      lockRetryMs: 1,
    });
    await manager.updateSource("core", {
      sdlHash: HASH_A,
      sdlPath: "schema.graphql",
    });
    expect((await manager.getSource("core"))?.sdlHash).toBe(HASH_A);
    await expect(fs.access(lockPath)).rejects.toBeInstanceOf(Error);
  });

  it("removes sources", async () => {
    const manager = new LockfileManager({ lockfilePath, configDir: directory });
    await manager.updateSource("core", {
      sdlHash: HASH_A,
      sdlPath: "schema.graphql",
    });
    await manager.removeSource("core");
    expect(await manager.getSource("core")).toBeUndefined();
  });

  it("rejects malformed or non-relative lockfile paths", async () => {
    await fs.writeFile(
      lockfilePath,
      JSON.stringify({
        lockfileVersion: 1,
        sources: {
          core: {
            sdlHash: HASH_A,
            sdlPath: path.join(directory, "absolute.graphql"),
            updatedAt: new Date().toISOString(),
            artifacts: {},
          },
        },
      }),
    );
    await expect(readLockfile(lockfilePath)).rejects.toBeInstanceOf(LockfileError);
  });

  it("rejects backslash paths written by another platform", async () => {
    await fs.writeFile(
      lockfilePath,
      JSON.stringify({
        lockfileVersion: 1,
        sources: {
          core: {
            sdlHash: HASH_A,
            sdlPath: "src\\graphql\\schema.graphql",
            updatedAt: new Date().toISOString(),
            artifacts: {},
          },
        },
      }),
    );
    await expect(readLockfile(lockfilePath)).rejects.toThrow(/POSIX relative path/);
  });

  it("rejects unsupported versions and invalid hashes", async () => {
    await fs.writeFile(
      lockfilePath,
      JSON.stringify({ lockfileVersion: 2, sources: {} }),
    );
    await expect(readLockfile(lockfilePath)).rejects.toThrow(/lockfileVersion/);

    await fs.writeFile(
      lockfilePath,
      JSON.stringify({
        lockfileVersion: 1,
        sources: {
          core: {
            sdlHash: "not-a-hash",
            sdlPath: "schema.graphql",
            updatedAt: new Date().toISOString(),
            artifacts: {},
          },
        },
      }),
    );
    await expect(readLockfile(lockfilePath)).rejects.toThrow(/sdlHash/);
  });

  it("normalizes platform separators and rejects config-dir-relative emptiness", () => {
    expect(normalizeToPosix("a\\b\\c.graphql")).toBe("a/b/c.graphql");
    expect(toPosixRelative(directory, path.join(directory, "a", "b.graphql"))).toBe(
      "a/b.graphql",
    );
    expect(() => toPosixRelative(directory, directory)).toThrow(LockfileError);
  });
});
