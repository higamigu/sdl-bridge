import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LockfileManager,
  SourceRunner,
  atomicWriteFile,
  hashBytes,
  readLockfile,
  type SchemaPayload,
  type SourceConfig,
} from "@sdl-bridge/core";
import {
  createTempDir,
  deferred,
  removeTempDir,
  sleep,
  waitFor,
} from "../../../test-utils/helpers.js";

function payloadFor(text: string): SchemaPayload {
  const bytes = new Uint8Array(Buffer.from(text, "utf8"));
  return { bytes, hash: hashBytes(bytes) };
}

function makeRunner(
  configDir: string,
  options: {
    sourceName?: string;
    outputs?: SourceConfig["outputs"];
    dependencies?: ConstructorParameters<typeof SourceRunner>[0]["dependencies"];
  } = {},
): { runner: SourceRunner; lockfile: LockfileManager; lockfilePath: string } {
  const lockfilePath = path.join(configDir, ".sdl-bridge.lock.json");
  const lockfile = new LockfileManager({ lockfilePath, configDir });
  const runner = new SourceRunner({
    sourceName: options.sourceName ?? "core",
    sourceConfig: {
      source: { type: "file", path: "unused.graphql" },
      documents: [],
      outputs: options.outputs ?? { sdl: { path: "generated/schema.graphql" } },
    },
    configDir,
    lockfile,
    ...(options.dependencies === undefined
      ? {}
      : { dependencies: options.dependencies }),
  });
  return { runner, lockfile, lockfilePath };
}

describe("SourceRunner", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("writes SDL and a lockfile with POSIX relative paths", async () => {
    const { runner } = makeRunner(directory);
    const sdl = "type Query {\n  hello: String!\n}\n";
    const result = await runner.sync(payloadFor(sdl));

    expect(result.status).toBe("written");
    expect(result.sdlPath).toBe("generated/schema.graphql");
    expect(await fs.readFile(path.join(directory, "generated/schema.graphql"), "utf8")).toBe(
      sdl,
    );

    const lockfile = await readLockfile(path.join(directory, ".sdl-bridge.lock.json"));
    const entry = lockfile.sources.core;
    expect(entry).toBeDefined();
    expect(entry?.sdlHash).toBe(hashBytes(sdl));
    expect(entry?.sdlPath).toBe("generated/schema.graphql");
    expect(entry?.artifacts).toEqual({
      "generated/schema.graphql": hashBytes(sdl),
    });
    expect(Number.isNaN(Date.parse(entry?.updatedAt ?? ""))).toBe(false);
    for (const storedPath of [entry?.sdlPath ?? "", ...Object.keys(entry?.artifacts ?? {})]) {
      expect(storedPath.includes("\\")).toBe(false);
      expect(path.isAbsolute(storedPath)).toBe(false);
    }
  });

  it("short-circuits identical hashes without touching artifacts or lockfile", async () => {
    const { runner, lockfilePath } = makeRunner(directory);
    const payload = payloadFor("type Query { a: String }\n");
    await runner.sync(payload);

    const sdlStatsBefore = await fs.stat(path.join(directory, "generated/schema.graphql"));
    const lockStatsBefore = await fs.stat(lockfilePath);
    await sleep(20);

    const second = await runner.sync(payload);
    expect(second.status).toBe("unchanged");
    const sdlStatsAfter = await fs.stat(path.join(directory, "generated/schema.graphql"));
    const lockStatsAfter = await fs.stat(lockfilePath);
    expect(sdlStatsAfter.mtimeMs).toBe(sdlStatsBefore.mtimeMs);
    expect(lockStatsAfter.mtimeMs).toBe(lockStatsBefore.mtimeMs);
  });

  it("repairs a tampered or missing artifact even when the hash is unchanged", async () => {
    const { runner } = makeRunner(directory);
    const payload = payloadFor("type Query { a: String }\n");
    await runner.sync(payload);

    const sdlPath = path.join(directory, "generated/schema.graphql");
    await fs.writeFile(sdlPath, "manually edited\n");
    const repaired = await runner.sync(payload);
    expect(repaired.status).toBe("written");
    expect(await fs.readFile(sdlPath, "utf8")).toBe("type Query { a: String }\n");

    await fs.unlink(sdlPath);
    const restored = await runner.sync(payload);
    expect(restored.status).toBe("written");
    expect(await fs.readFile(sdlPath, "utf8")).toBe("type Query { a: String }\n");
  });

  it("bypasses the short-circuit when force is set", async () => {
    const { runner } = makeRunner(directory);
    const payload = payloadFor("type Query { a: String }\n");
    await runner.sync(payload);
    const before = await fs.stat(path.join(directory, "generated/schema.graphql"));
    await sleep(20);
    const forced = await runner.sync(payload, { force: true });
    const after = await fs.stat(path.join(directory, "generated/schema.graphql"));
    expect(forced.status).toBe("written");
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
  });

  it("uses the node_modules cache fallback and excludes it from artifacts", async () => {
    const { runner } = makeRunner(directory, { outputs: {} });
    expect(runner.sdlPathRelative).toBe(
      "node_modules/.cache/sdl-bridge/core.schema.graphql",
    );
    const result = await runner.sync(payloadFor("type Query { cached: Boolean }\n"));
    expect(result.status).toBe("written");
    expect(result.artifacts).toEqual({});

    const cachePath = path.join(
      directory,
      "node_modules/.cache/sdl-bridge/core.schema.graphql",
    );
    expect(await fs.readFile(cachePath, "utf8")).toBe(
      "type Query { cached: Boolean }\n",
    );
    const lockfile = await readLockfile(path.join(directory, ".sdl-bridge.lock.json"));
    expect(lockfile.sources.core?.sdlPath).toBe(
      "node_modules/.cache/sdl-bridge/core.schema.graphql",
    );
    expect(lockfile.sources.core?.artifacts).toEqual({});
  });

  it("still stages cache-fallback SDL when other output types are configured", async () => {
    const { runner } = makeRunner(directory, {
      outputs: { codegen: { generates: { "generated/types.ts": {} } } },
    });
    const result = await runner.sync(payloadFor("type Query { staged: Boolean }\n"));
    expect(result.status).toBe("written");
    expect(runner.sdlPathRelative).toBe(
      "node_modules/.cache/sdl-bridge/core.schema.graphql",
    );
    expect(result.artifacts).toEqual({});
  });

  it("serializes per-source jobs and coalesces intermediate updates", async () => {
    const gate = deferred<void>();
    let writeCalls = 0;
    const { runner } = makeRunner(directory, {
      dependencies: {
        atomicWrite: async (filePath, data) => {
          writeCalls += 1;
          if (writeCalls === 1) {
            await gate.promise;
          }
          await atomicWriteFile(filePath, data);
        },
      },
    });

    const first = runner.sync(payloadFor("type Query { v: Int } # A\n"));
    await waitFor(() => writeCalls === 1, { message: "first write did not start" });
    const second = runner.sync(payloadFor("type Query { v: Int } # B\n"));
    const third = runner.sync(payloadFor("type Query { v: Int } # C\n"));

    gate.resolve();
    const [firstResult, secondResult, thirdResult] = await Promise.all([
      first,
      second,
      third,
    ]);

    expect(firstResult.status).toBe("written");
    expect(secondResult.status).toBe("coalesced");
    expect(thirdResult.status).toBe("written");
    expect(writeCalls).toBe(2);

    const finalSdl = await fs.readFile(
      path.join(directory, "generated/schema.graphql"),
      "utf8",
    );
    expect(finalSdl).toContain("# C");
    const lockfile = await readLockfile(path.join(directory, ".sdl-bridge.lock.json"));
    expect(lockfile.sources.core?.sdlHash).toBe(
      hashBytes("type Query { v: Int } # C\n"),
    );
  });

  it("drains in-flight work through idle()", async () => {
    const gate = deferred<void>();
    const { runner } = makeRunner(directory, {
      dependencies: {
        atomicWrite: async (filePath, data) => {
          await gate.promise;
          await atomicWriteFile(filePath, data);
        },
      },
    });
    const pending = runner.sync(payloadFor("type Query { slow: Boolean }\n"));
    const idle = runner.idle();
    let idleResolved = false;
    void idle.then(() => {
      idleResolved = true;
    });
    await sleep(20);
    expect(idleResolved).toBe(false);
    gate.resolve();
    await pending;
    await idle;
    expect(idleResolved).toBe(true);
  });
});
