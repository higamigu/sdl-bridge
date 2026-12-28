import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BridgeCoordinator,
  LockfileManager,
  SourceRunner,
  check,
  collectDocumentInputs,
  computeInputsHash,
  hashBytes,
  stableStringify,
  validate,
  type CodegenCliModule,
  type SchemaPayload,
  type SdlBridgeConfig,
  type SourceConfig,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir, waitFor } from "../../../test-utils/helpers.js";

const CORE_NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));
const SDL = "type Query {\n  hello: String!\n  other: Int\n}\n";
const SDL_HASH = "0".repeat(64);
const QUERY = 'import { gql } from "graphql-tag";\nexport const Q = gql`query Hello { hello }`;\n';
const VUE_SCRIPT = QUERY.replace("export ", "");
const TYPES = { plugins: ["typescript", "typescript-operations"] };

let directory: string;

beforeEach(async () => {
  directory = await createTempDir();
});

afterEach(async () => {
  await removeTempDir(directory);
});

async function write(relativePath: string, content: string): Promise<void> {
  const absolute = path.join(directory, relativePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, content);
}

function payload(text = SDL): SchemaPayload {
  const bytes = new Uint8Array(Buffer.from(text, "utf8"));
  return { bytes, hash: hashBytes(bytes) };
}

function source(overrides: Partial<SourceConfig>): SourceConfig {
  return {
    source: { type: "file", path: "upstream.graphql" },
    documents: ["src/**/*.ts"],
    outputs: { sdl: { path: "generated/schema.graphql" } },
    ...overrides,
  };
}

function runnerFor(
  sourceConfig: SourceConfig,
  extra: Partial<ConstructorParameters<typeof SourceRunner>[0]> = {},
): SourceRunner {
  return new SourceRunner({
    sourceName: "core",
    sourceConfig,
    configDir: directory,
    lockfile: new LockfileManager({
      lockfilePath: ".sdl-bridge.lock.json",
      configDir: directory,
    }),
    ...extra,
  });
}

/** Emits `files` and serves `config` as the codegen config file. */
function fakeCli(
  files: Record<string, string>,
  config: Record<string, unknown> = {},
): { importCodegen: () => Promise<CodegenCliModule>; seen: Record<string, unknown>[] } {
  const seen: Record<string, unknown>[] = [];
  return {
    seen,
    importCodegen: async () => ({
      loadCodegenConfig: async ({ configFilePath }) => ({ filepath: configFilePath, config }),
      generate: async (resolved) => {
        seen.push(resolved);
        return Object.entries(files).map(([filename, content]) => ({ filename, content }));
      },
    }),
  };
}

async function inputsHash(sourceConfig: SourceConfig): Promise<string> {
  return computeInputsHash({ sourceConfig, configDir: directory, sdlHash: SDL_HASH });
}

describe("generated outputs are not inputs", () => {
  it("excludes files generated through a codegen configFile (#3)", async () => {
    const generated = "src/generated/graphql.ts";
    await write("codegen.ts", "export default {};\n");
    await write("src/query.ts", QUERY);
    const cli = fakeCli(
      { [generated]: QUERY },
      { documents: ["src/**/*.ts"], generates: { [generated]: TYPES } },
    );
    const config: SdlBridgeConfig = {
      sources: {
        core: source({
          outputs: {
            sdl: { path: "generated/schema.graphql" },
            codegen: { configFile: "codegen.ts" },
          },
        }),
      },
    };
    const runner = runnerFor(config.sources.core!, { dependencies: { codegen: cli } });

    expect((await runner.sync(payload())).status).toBe("written");
    expect((await runner.sync(payload())).status).toBe("unchanged");
    expect((await validate(config, { configDir: directory })).diagnostics).toEqual([]);
  });

  it("excludes the cached SDL of a custom cacheDir (#3)", async () => {
    const runner = runnerFor(
      source({
        documents: ["src/**/*.graphql"],
        outputs: { custom: { command: "true", outputs: [] } },
      }),
      { cacheDir: "src/cache" },
    );
    expect((await runner.sync(payload())).status).toBe("written");
    expect((await runner.sync(payload())).status).toBe("unchanged");
  });

  it("excludes the outputs of sibling sources (#4)", async () => {
    await fs.symlink(CORE_NODE_MODULES, path.join(directory, "node_modules"), "dir");
    await write("core.graphql", SDL);
    await write("billing.graphql", "type Query {\n  invoices: Int\n}\n");
    await write("src/hello.graphql", "query Hello { hello }\n");
    const sibling = (name: string, documents: string[]): SourceConfig => ({
      source: { type: "file", path: `${name}.graphql` },
      documents,
      outputs: {
        sdl: { path: `src/graphql/${name}.schema.graphql` },
        codegen: {
          generates: { [`src/graphql/${name}.generated.ts`]: TYPES },
          options: { silent: true, ignoreNoDocuments: true },
        },
      },
    });
    const config: SdlBridgeConfig = {
      sources: {
        core: sibling("core", ["src/**/*.ts", "src/**/*.graphql"]),
        billing: sibling("billing", ["billing/**/*.ts"]),
      },
    };
    const sync = async (): Promise<Array<string | undefined>> =>
      (
        await new BridgeCoordinator({
          config,
          configPath: path.join(directory, "sdl-bridge.config.json"),
          logger: "silent",
        }).sync()
      ).map(({ result, error }) => error?.message ?? result?.status);

    expect(await sync()).toEqual(["written", "written"]);
    expect(await sync()).toEqual(["unchanged", "unchanged"]);
    await write("billing.graphql", "type Query {\n  invoices: Int\n  total: Int\n}\n");
    expect(await sync()).toEqual(["unchanged", "written"]);

    const report = await check(config, {
      configDir: directory,
      artifacts: true,
      stalePolicy: "off",
    });
    expect(report.diagnostics).toEqual([]);
  });

  it("keeps sibling outputs out of the documents given to codegen (#4)", async () => {
    // graphql-codegen itself ignores only the `generates` files of the same run.
    await write("src/query.ts", QUERY);
    await write("src/billing.generated.ts", QUERY.replace("Hello", "Invoices"));
    const core = source({
      outputs: { codegen: { generates: { "src/core.generated.ts": TYPES } } },
    });
    const billing = source({
      outputs: { codegen: { generates: { "src/billing.generated.ts": TYPES } } },
    });
    const cli = fakeCli({ "src/core.generated.ts": "export {};\n" });
    await runnerFor(core, {
      sources: { core, billing },
      dependencies: { codegen: cli },
    }).sync(payload());
    expect(cli.seen[0]?.documents).toContain("src/**/*.ts");
    expect(cli.seen[0]?.documents).toContain("!src/billing.generated.ts");
  });

  it("hides sibling outputs from the real graphql-codegen (#4)", async () => {
    await fs.symlink(CORE_NODE_MODULES, path.join(directory, "node_modules"), "dir");
    await write("src/query.ts", QUERY);
    // Read as a document, this would be a conflicting operation "Hello".
    await write("src/(group)/[id]/billing.ts", QUERY.replace("{ hello }", "{ other }"));
    const core = source({
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: { generates: { "generated/types.ts": TYPES }, options: { silent: true } },
      },
    });
    const billing = source({
      outputs: { custom: { command: "true", outputs: ["src/(group)/[id]/billing.ts"] } },
    });
    const sources = { core, billing };
    expect((await runnerFor(core, { sources }).sync(payload())).status).toBe("written");
    const report = await check(
      { sources },
      { configDir: directory, sourceNames: ["core"], artifacts: true, stalePolicy: "off" },
    );
    expect(report.diagnostics).toEqual([]);
  });

  it("excludes only generated files of a near-operation-file preset (#7)", async () => {
    await write("src/query.ts", QUERY);
    await write("src/query.generated.ts", QUERY);
    await write("src/other.gen.ts", QUERY);
    const collect = async (target: Record<string, unknown>): Promise<string[]> =>
      (
        await collectDocumentInputs(
          source({ outputs: { codegen: { generates: { "src/": target } } } }),
          directory,
        )
      ).map((input) => input.path);

    expect(await collect({ preset: "near-operation-file" })).toEqual([
      "src/other.gen.ts",
      "src/query.ts",
    ]);
    expect(
      await collect({
        preset: "near-operation-file-preset",
        presetConfig: { extension: ".gen.ts" },
      }),
    ).toEqual(["src/query.generated.ts", "src/query.ts"]);
    // Imported preset object: recognized by its options.
    expect(
      await collect({ preset: {}, presetConfig: { baseTypesPath: "types.ts" } }),
    ).toEqual(["src/other.gen.ts", "src/query.ts"]);
    // The client preset owns its whole directory.
    expect(await collect({ preset: "client" })).toEqual([]);
  });

  it("uses the lockfile when a preset extension does not identify its files (#7)", async () => {
    await write("src/query.graphql", "query Hello { hello }\n");
    await write("src/helper.ts", QUERY.replace("Hello", "Helper"));
    const core = source({
      documents: ["src/**/*.{ts,graphql}"],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        codegen: {
          generates: {
            "src/": { preset: "near-operation-file", presetConfig: { extension: ".ts" } },
          },
        },
      },
    });
    const cli = fakeCli({ "src/query.ts": QUERY });
    const runner = runnerFor(core, { dependencies: { codegen: cli } });
    expect((await runner.sync(payload())).status).toBe("written");
    expect((await runner.sync(payload())).status).toBe("unchanged");
    const report = await validate({ sources: { core } }, { configDir: directory });
    expect(report.diagnostics).toEqual([]);
    expect(report.sources.core?.documentCount).toBe(2);
  });

  it("watches documents inside a near-operation-file directory (#7)", async () => {
    await write("upstream.graphql", SDL);
    await write("src/query.ts", QUERY);
    const cli = fakeCli({ "src/query.generated.ts": "export {};\n" });
    const coordinator = new BridgeCoordinator({
      config: {
        sources: {
          core: source({
            outputs: {
              codegen: { generates: { "src/": { preset: "near-operation-file" } } },
            },
          }),
        },
      },
      configPath: path.join(directory, "sdl-bridge.config.json"),
      logger: "silent",
      fileDebounceMs: 20,
      runnerDependencies: { codegen: cli },
    });
    try {
      await coordinator.start();
      expect(cli.seen).toHaveLength(1);
      await write("src/query.ts", QUERY.replace("Hello", "Again"));
      await waitFor(() => cli.seen.length === 2);
    } finally {
      await coordinator.stop();
    }
  });
});

describe("inputsHash", () => {
  const codegen = source({
    documents: ["src/**/*.{ts,vue,graphql}"],
    outputs: { codegen: { generates: { "generated/types.ts": TYPES } } },
  });

  it("orders documents by their POSIX relative path (#5)", async () => {
    // "/" sorts before "A" but the Windows separator "\\" sorts after it.
    await write("src/user/a.ts", QUERY);
    await write("src/userAdmin/b.ts", QUERY);
    await write("src/user.ts", QUERY);
    const inputs = await collectDocumentInputs(codegen, directory);
    expect(inputs.map((input) => input.path)).toEqual([
      "src/user.ts",
      "src/user/a.ts",
      "src/userAdmin/b.ts",
    ]);
  });

  it("ignores documents of an SDL-only source (#6)", async () => {
    await write("src/query.ts", QUERY);
    const before = await inputsHash(source({}));
    await write("src/query.ts", QUERY.replace("Hello", "Changed"));
    expect(await inputsHash(source({}))).toBe(before);
  });

  it("changes with operations but not with surrounding code (#6)", async () => {
    await write("src/query.ts", QUERY);
    await write("src/View.vue", `<script setup lang="ts">\n${VUE_SCRIPT}</script>\n`);
    const before = await inputsHash(codegen);

    await write("src/query.ts", `${QUERY}export const add = (a: number) => a + 1;\n`);
    await write("src/utils.ts", "export const useQuery = 'graphql';\n");
    await write("src/View.vue", `<script setup lang="ts">\n${VUE_SCRIPT}const x = 1;\n</script>\n`);
    expect(await inputsHash(codegen)).toBe(before);

    await write("src/query.ts", QUERY.replace("{ hello }", "{ hello other }"));
    const changed = await inputsHash(codegen);
    expect(changed).not.toBe(before);
    await write("src/View.vue", `<script setup>\n${VUE_SCRIPT.replace("Hello", "V")}</script>\n`);
    expect(await inputsHash(codegen)).not.toBe(changed);
  });

  it("respects a custom pluckConfig (#6)", async () => {
    const custom = source({
      outputs: {
        codegen: {
          generates: { "generated/types.ts": TYPES },
          options: { pluckConfig: { globalGqlIdentifierName: "sql" } },
        },
      },
    });
    await write("src/query.ts", "export const Q = sql`query A { hello }`;\n");
    const before = await inputsHash(custom);
    await write("src/query.ts", "export const Q = sql`query B { hello }`;\n");
    expect(await inputsHash(custom)).not.toBe(before);
  });

  it("hashes whole files that cannot be parsed (#6)", async () => {
    await write("src/broken.ts", "const = gql`query A { hello }`;\n");
    const before = await inputsHash(codegen);
    await write("src/broken.ts", "const = gql`query B { hello }`;\n");
    expect(await inputsHash(codegen)).not.toBe(before);
  });

  it("hashes whole files for custom hooks, which may read anything (#6)", async () => {
    const custom = source({ outputs: { custom: { command: "true" } } });
    await write("src/utils.ts", "export const a = 1;\n");
    const before = await inputsHash(custom);
    await write("src/utils.ts", "export const a = 2;\n");
    expect(await inputsHash(custom)).not.toBe(before);
  });

  it("serializes RegExp, Date, Set and Map values (#8)", () => {
    const serialized = [
      { value: /foo/ },
      { value: /bar/ },
      { value: /foo/i },
      { value: new Date(1000) },
      { value: new Date(2000) },
      { value: new Set(["a"]) },
      { value: new Set(["b"]) },
      { value: new Map([["a", 1]]) },
      { value: new Map([["a", 2]]) },
      { value: new URL("https://example.com/") },
      { value: {} },
    ].map(stableStringify);
    expect(new Set(serialized).size).toBe(serialized.length);
    expect(stableStringify(new Set(["a", "b"]))).toBe(stableStringify(new Set(["b", "a"])));
    expect(stableStringify(new Map([["a", 1], ["b", 2]]))).toBe(
      stableStringify(new Map([["b", 2], ["a", 1]])),
    );
  });

  it("follows codegen document overrides (#8)", async () => {
    const generates = { "generated/types.ts": TYPES };
    const perOutput = { "generated/types.ts": { ...TYPES, documents: "ops/**/*.graphql" } };
    for (const codegenConfig of [
      { generates, options: { documents: ["ops/**/*.graphql"] } },
      { generates: perOutput },
      { generates, options: { cwd: "ops", documents: "*.graphql" } },
    ]) {
      const overridden = source({ outputs: { codegen: codegenConfig } });
      await write("ops/a.graphql", "query A { hello }\n");
      const before = await inputsHash(overridden);
      await write("ops/a.graphql", "query A { other }\n");
      expect(await inputsHash(overridden)).not.toBe(before);
    }
  });

  it("follows the documents of a codegen configFile (#8)", async () => {
    await write("codegen.ts", "export default {};\n");
    await write("src/query.ts", QUERY);
    await write("ops/a.graphql", "query A { hello }\n");
    const cli = fakeCli(
      { "generated/types.ts": "export {};\n" },
      { documents: ["ops/**/*.graphql"], generates: { "generated/types.ts": TYPES } },
    );
    const runner = runnerFor(
      source({
        outputs: {
          sdl: { path: "generated/schema.graphql" },
          codegen: { configFile: "codegen.ts" },
        },
      }),
      { dependencies: { codegen: cli } },
    );
    await runner.sync(payload());
    await write("src/query.ts", QUERY.replace("Hello", "NotRead"));
    expect((await runner.sync(payload())).status).toBe("unchanged");
    await write("ops/a.graphql", "query A { other }\n");
    expect((await runner.sync(payload())).status).toBe("written");
  });
});
