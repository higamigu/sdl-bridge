import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LockfileManager,
  SourceRunner,
  check,
  hashBytes,
  readLockfile,
  type SdlBridgeConfig,
  type SchemaPayload,
  type SourceConfig,
} from "@sdl-bridge/core";
import {
  createTempDir,
  removeTempDir,
  sleep,
} from "../../../test-utils/helpers.js";

const CORE_NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));
const SCHEMA = "type Query {\n  hello: String!\n}\n";

function payloadFor(text: string): SchemaPayload {
  const bytes = new Uint8Array(Buffer.from(text, "utf8"));
  return { bytes, hash: hashBytes(bytes) };
}

async function write(relativePath: string, content: string): Promise<void> {
  const absolute = path.join(directory, relativePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, content);
}

async function signature(filePath: string): Promise<{ mtimeMs: number; size: number }> {
  const stats = await fs.stat(filePath);
  return { mtimeMs: stats.mtimeMs, size: stats.size };
}

async function linkNodeModules(): Promise<void> {
  await fs.symlink(
    CORE_NODE_MODULES,
    path.join(directory, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function runnerFor(
  sourceConfig: SourceConfig,
  dependencies?: ConstructorParameters<typeof SourceRunner>[0]["dependencies"],
  validation?: SdlBridgeConfig["validation"],
): SourceRunner {
  const lockfile = new LockfileManager({
    lockfilePath: path.join(directory, ".sdl-bridge.lock.json"),
    configDir: directory,
  });
  return new SourceRunner({
    sourceName: "core",
    sourceConfig,
    configDir: directory,
    lockfile,
    ...(validation === undefined ? {} : { validation }),
    ...(dependencies === undefined ? {} : { dependencies }),
  });
}

function fakeCodegen(): {
  dependencies: ConstructorParameters<typeof SourceRunner>[0]["dependencies"];
  calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    dependencies: {
      codegen: {
        importCodegen: async () => ({
          generate: async (config) => {
            calls += 1;
            return Object.keys((config.generates as Record<string, unknown>) ?? {}).map(
              (filename) => ({
                filename,
                content: `export const generated = ${JSON.stringify(filename)};\n`,
              }),
            );
          },
        }),
      },
    },
  };
}

let directory: string;

beforeEach(async () => {
  directory = await createTempDir();
  await write("schema.graphql", SCHEMA);
  await write(
    "src/query.ts",
    [
      'import { gql } from "graphql-tag";',
      "",
      "export const Q = gql`",
      "  query Hello {",
      "    hello",
      "  }",
      "`;",
      "",
    ].join("\n"),
  );
});

afterEach(async () => {
  await removeTempDir(directory);
});

describe("codegen freshness (SB-05)", () => {
  it("regenerates when an operation changes, preserves mtimes when it does not", async () => {
    await linkNodeModules();
    const sourceConfig: SourceConfig = {
      source: { type: "file", path: "schema.graphql" },
      documents: ["src/**/*.ts"],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: {
          generates: {
            "generated/types.ts": {
              plugins: ["typescript", "typescript-operations"],
            },
          },
        },
      },
    };
    const config: SdlBridgeConfig = { stalePolicy: "off", sources: { core: sourceConfig } };
    const runner = runnerFor(sourceConfig);
    const payload = payloadFor(SCHEMA);

    const first = await runner.sync(payload);
    expect(first.status).toBe("written");
    const generatedPath = path.join(directory, "generated/types.ts");
    expect(await fs.readFile(generatedPath, "utf8")).toContain("HelloQuery");

    const lockfilePath = path.join(directory, ".sdl-bridge.lock.json");
    const entry = (await readLockfile(lockfilePath)).sources.core;
    expect(entry?.inputsHash).toMatch(/^[a-f0-9]{64}$/);

    await sleep(20);
    const before = await Promise.all(
      [generatedPath, lockfilePath].map((filePath) => signature(filePath)),
    );
    const second = await runner.sync(payload);
    expect(second.status).toBe("unchanged");
    expect(
      await Promise.all([generatedPath, lockfilePath].map((filePath) => signature(filePath))),
    ).toEqual(before);

    // Fixture D: renaming the operation must regenerate the types.
    await write(
      "src/query.ts",
      [
        'import { gql } from "graphql-tag";',
        "",
        "export const Q = gql`",
        "  query HelloAgain {",
        "    hello",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );
    const renamed = await runner.sync(payload);
    expect(renamed.status).toBe("written");
    const regenerated = await fs.readFile(generatedPath, "utf8");
    expect(regenerated).toContain("HelloAgainQuery");
    expect(regenerated).not.toContain("HelloQuery");

    await sleep(20);
    const stable = await Promise.all(
      [generatedPath, lockfilePath].map((filePath) => signature(filePath)),
    );
    const third = await runner.sync(payload);
    expect(third.status).toBe("unchanged");
    expect(
      await Promise.all([generatedPath, lockfilePath].map((filePath) => signature(filePath))),
    ).toEqual(stable);

    // check --artifacts fails while the generated file is stale.
    await write(
      "src/query.ts",
      [
        'import { gql } from "graphql-tag";',
        "",
        "export const Q = gql`",
        "  query HelloThird {",
        "    hello",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );
    const beforeCheck = await Promise.all(
      [generatedPath, lockfilePath].map((filePath) => signature(filePath)),
    );
    const stale = await check({
      config,
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(stale.exitCode).toBe(3);
    expect(
      stale.diagnostics.some((diagnostic) => diagnostic.code === "STALE_ARTIFACT"),
    ).toBe(true);
    // `check --artifacts` must never write generated files or the lockfile.
    expect(
      await Promise.all([generatedPath, lockfilePath].map((filePath) => signature(filePath))),
    ).toEqual(beforeCheck);

    // A normal sync brings it back in line, after which check --artifacts passes.
    expect((await runner.sync(payload)).status).toBe("written");
    const fresh = await check({
      config,
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(fresh.exitCode).toBe(0);
    expect(fresh.diagnostics).toEqual([]);
  }, 30_000);

  it("reports a missing generated file as a stale artifact", async () => {
    await linkNodeModules();
    const sourceConfig: SourceConfig = {
      source: { type: "file", path: "schema.graphql" },
      documents: ["src/**/*.ts"],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: {
          generates: {
            "generated/types.ts": {
              plugins: ["typescript", "typescript-operations"],
            },
          },
        },
      },
    };
    const config: SdlBridgeConfig = { stalePolicy: "off", sources: { core: sourceConfig } };
    const runner = runnerFor(sourceConfig);
    const payload = payloadFor(SCHEMA);
    await runner.sync(payload);

    await fs.rm(path.join(directory, "generated/types.ts"));
    const report = await check({
      config,
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(report.exitCode).toBe(3);
    expect(
      report.diagnostics.find((diagnostic) => diagnostic.code === "STALE_ARTIFACT"),
    ).toMatchObject({ file: "generated/types.ts" });
  }, 30_000);

  it("regenerates when a new inline generates target is added", async () => {
    const fake = fakeCodegen();
    const base: SourceConfig = {
      source: { type: "file", path: "schema.graphql" },
      documents: [],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: { generates: { "generated/a.ts": {} } },
      },
    };
    const runner = runnerFor(base, fake.dependencies);
    const payload = payloadFor(SCHEMA);
    expect((await runner.sync(payload)).status).toBe("written");

    const expanded: SourceConfig = {
      ...base,
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: {
          generates: {
            "generated/a.ts": {},
            "generated/b.ts": {},
          },
        },
      },
    };
    const expandedRunner = runnerFor(expanded, fake.dependencies);
    const result = await expandedRunner.sync(payload);
    expect(result.status).toBe("written");
    expect(await fs.readFile(path.join(directory, "generated/b.ts"), "utf8")).toContain(
      "generated/b.ts",
    );

    const entry = (
      await readLockfile(path.join(directory, ".sdl-bridge.lock.json"))
    ).sources.core;
    expect(entry?.artifacts["generated/a.ts"]).toBeDefined();
    expect(entry?.artifacts["generated/b.ts"]).toBeDefined();
    expect(fake.calls()).toBe(2);
  });

  it("reports recorded artifacts that the config no longer generates", async () => {
    const fake = fakeCodegen();
    const lockfilePath = path.join(directory, ".sdl-bridge.lock.json");
    const source = (outputs: SourceConfig["outputs"]): SourceConfig => ({
      source: { type: "file", path: "schema.graphql" },
      documents: [],
      outputs: { sdl: { path: "generated/schema.graphql" }, ...outputs },
    });
    const report = async (sourceConfig: SourceConfig) =>
      check({
        config: { stalePolicy: "off", sources: { core: sourceConfig } },
        configDir: directory,
        artifacts: true,
        codegenDependencies: fake.dependencies!.codegen!,
      });
    const custom = {
      command: "node -e \"require('fs').writeFileSync('generated/hook.txt', 'x')\"",
      outputs: ["./generated/hook.txt"],
    };
    const full = source({
      codegen: { generates: { "generated/a.ts": {}, "generated/b.ts": {} } },
      custom,
    });
    await runnerFor(full, fake.dependencies).sync(payloadFor(SCHEMA));
    expect((await report(full)).diagnostics).toEqual([]);

    const oneTarget = source({ codegen: { generates: { "generated/a.ts": {} } }, custom });
    const partial = await report(oneTarget);
    expect(partial.exitCode).toBe(3);
    expect(partial.diagnostics).toMatchObject([
      { code: "STALE_ARTIFACT", severity: "error", file: "generated/b.ts" },
    ]);

    // Also when codegen or the hook is removed completely.
    const orphans = (await report(source({}))).diagnostics;
    expect(orphans.map(({ code, file }) => [code, file])).toEqual([
      ["STALE_ARTIFACT", "generated/a.ts"],
      ["STALE_ARTIFACT", "generated/b.ts"],
      ["STALE_ARTIFACT", "generated/hook.txt"],
    ]);

    // The hint works: sync drops the old entry.
    await runnerFor(oneTarget, fake.dependencies).sync(payloadFor(SCHEMA));
    expect((await report(oneTarget)).diagnostics).toEqual([]);
    expect(
      Object.keys((await readLockfile(lockfilePath)).sources.core!.artifacts),
    ).not.toContain("generated/b.ts");
  });

  it("regenerates a legacy lockfile entry that has no inputsHash", async () => {
    const fake = fakeCodegen();
    const sourceConfig: SourceConfig = {
      source: { type: "file", path: "schema.graphql" },
      documents: [],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: { generates: { "generated/types.ts": {} } },
      },
    };
    const runner = runnerFor(sourceConfig, fake.dependencies);
    const payload = payloadFor(SCHEMA);
    expect((await runner.sync(payload)).status).toBe("written");

    const lockfilePath = path.join(directory, ".sdl-bridge.lock.json");
    const parsed = JSON.parse(await fs.readFile(lockfilePath, "utf8")) as {
      sources: Record<string, Record<string, unknown>>;
    };
    delete parsed.sources.core!.inputsHash;
    await fs.writeFile(lockfilePath, `${JSON.stringify(parsed, null, 2)}\n`);

    const result = await runner.sync(payload);
    expect(result.status).toBe("written");
    expect(fake.calls()).toBe(2);
    expect((await readLockfile(lockfilePath)).sources.core?.inputsHash).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  it("regenerates codegen when only clientSchema changes, and check --artifacts sees it", async () => {
    await linkNodeModules();
    await write("schema.graphql", "type Query { product: Product! }\ntype Product { id: ID! }\n");
    await write("schema/client.graphql", "extend type Product { isFav: Boolean! }\n");
    await write(
      "src/query.ts",
      [
        'import { gql } from "graphql-tag";',
        "",
        "export const Q = gql`",
        "  query Product {",
        "    product { id isFav @client }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const sourceConfig: SourceConfig = {
      source: { type: "file", path: "schema.graphql" },
      documents: ["src/**/*.ts"],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: {
          generates: {
            "generated/types.ts": {
              plugins: ["typescript", "typescript-operations"],
            },
          },
        },
      },
    };
    const config: SdlBridgeConfig = {
      stalePolicy: "off",
      validation: { clientSchema: "schema/client.graphql" },
      sources: { core: sourceConfig },
    };
    const runner = runnerFor(sourceConfig, undefined, config.validation);
    const payload = payloadFor(
      "type Query { product: Product! }\ntype Product { id: ID! }\n",
    );

    expect((await runner.sync(payload)).status).toBe("written");
    const generated = await fs.readFile(
      path.join(directory, "generated/types.ts"),
      "utf8",
    );
    expect(generated).toContain("isFav");

    const fresh = await check({
      config,
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(fresh.exitCode).toBe(0);

    await write("schema/client.graphql", "extend type Product { isFav: Boolean! note: String }\n");
    const stale = await check({
      config,
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(stale.exitCode).toBe(3);
    expect(
      stale.diagnostics.some((diagnostic) => diagnostic.code === "STALE_ARTIFACT"),
    ).toBe(true);

    expect((await runner.sync(payload)).status).toBe("written");
    expect((await fs.readFile(path.join(directory, "generated/types.ts"), "utf8"))).toContain("note");
    const recovered = await check({
      config,
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(recovered.exitCode).toBe(0);
  }, 30_000);
});
