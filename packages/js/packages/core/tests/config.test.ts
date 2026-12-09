import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONFIG_FILE_NAMES,
  ConfigError,
  defineConfig,
  findConfigFile,
  loadConfig,
  validateConfig,
  type SdlBridgeConfig,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

function validConfig(): SdlBridgeConfig {
  return {
    tamperCheck: true,
    stalePolicy: "if-reachable",
    sources: {
      core: {
        source: { type: "file", path: "schema.graphql" },
        documents: ["src/**/*.graphql"],
        outputs: { sdl: { path: "generated/schema.graphql" } },
      },
    },
  };
}

describe("config", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("defineConfig is an identity helper", () => {
    const config = validConfig();
    expect(defineConfig(config)).toBe(config);
  });

  it("searches upward for a config file", async () => {
    const nested = path.join(directory, "apps", "frontend", "src");
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(
      path.join(directory, "sdl-bridge.config.json"),
      JSON.stringify(validConfig()),
    );
    expect(findConfigFile(nested)).toBe(
      path.join(directory, "sdl-bridge.config.json"),
    );
    const loaded = await loadConfig({ cwd: nested });
    expect(loaded.configPath).toBe(path.join(directory, "sdl-bridge.config.json"));
    expect(loaded.configDir).toBe(directory);
    expect(loaded.config.sources.core?.documents).toEqual(["src/**/*.graphql"]);
  });

  it("loads an explicit JSON config path relative to cwd", async () => {
    await fs.writeFile(
      path.join(directory, "custom.json"),
      JSON.stringify(validConfig()),
    );
    const loaded = await loadConfig({
      cwd: directory,
      configPath: "custom.json",
    });
    expect(loaded.configPath).toBe(path.join(directory, "custom.json"));
  });

  it("accepts a directory for --config and searches within it", async () => {
    await fs.writeFile(
      path.join(directory, "sdl-bridge.config.mjs"),
      `export default ${JSON.stringify(validConfig())};\n`,
    );
    const loaded = await loadConfig({ cwd: directory, configPath: "." });
    expect(loaded.configPath).toBe(path.join(directory, "sdl-bridge.config.mjs"));
  });

  it("loads TypeScript configs through jiti", async () => {
    await fs.writeFile(
      path.join(directory, "sdl-bridge.config.ts"),
      [
        "const config = {",
        '  stalePolicy: "strict" as const,',
        "  sources: {",
        "    core: {",
        '      source: { type: "file" as const, path: "schema.graphql" },',
        "      documents: [],",
        '      outputs: { sdl: { path: "generated/schema.graphql" } },',
        "    },",
        "  },",
        "};",
        "export default config;",
        "",
      ].join("\n"),
    );
    const loaded = await loadConfig({ cwd: directory });
    expect(loaded.config.stalePolicy).toBe("strict");
    expect(loaded.config.sources.core?.source).toEqual({
      type: "file",
      path: "schema.graphql",
    });
  });

  it("throws ConfigError when no config exists", async () => {
    await expect(loadConfig({ cwd: directory })).rejects.toThrow(ConfigError);
    await expect(loadConfig({ cwd: directory })).rejects.toThrow(
      new RegExp(CONFIG_FILE_NAMES[0] ?? "sdl-bridge.config"),
    );
  });

  it("throws ConfigError for missing explicit paths", async () => {
    await expect(
      loadConfig({ cwd: directory, configPath: "missing.json" }),
    ).rejects.toThrow(/Config file not found/);
  });

  it("throws ConfigError for invalid JSON", async () => {
    await fs.writeFile(path.join(directory, "sdl-bridge.config.json"), "{ nope");
    await expect(loadConfig({ cwd: directory })).rejects.toThrow(/not valid JSON/);
  });

  it("validates the config shape and endpoint details", () => {
    expect(() => validateConfig(validConfig())).not.toThrow();

    expect(() => validateConfig({ sources: {} })).toThrow(/at least one source/);
    expect(() => validateConfig({})).toThrow(/sources/);

    const missingOutputs = validConfig() as unknown as Record<string, unknown>;
    (missingOutputs.sources as Record<string, { outputs: unknown }>).core!.outputs = {};
    expect(() => validateConfig(missingOutputs)).toThrow(/at least one of sdl/);

    const badUrl = validConfig() as unknown as Record<string, unknown>;
    (badUrl.sources as Record<string, { source: unknown }>).core!.source = {
      type: "http",
      url: "ftp://example.com/schema.graphql",
    };
    expect(() => validateConfig(badUrl)).toThrow(/http or https/);

    const relativeUrl = validConfig() as unknown as Record<string, unknown>;
    (relativeUrl.sources as Record<string, { source: unknown }>).core!.source = {
      type: "http",
      url: "/v1/schema.graphql",
    };
    expect(() => validateConfig(relativeUrl)).toThrow(/absolute URL/);

    const badPolicy = {
      ...validConfig(),
      stalePolicy: "sometimes",
    } as unknown;
    expect(() => validateConfig(badPolicy)).toThrow(/stalePolicy/);

    const missingDocuments = validConfig() as unknown as Record<string, unknown>;
    delete (missingDocuments.sources as Record<string, Record<string, unknown>>).core!
      .documents;
    expect(() => validateConfig(missingDocuments)).toThrow(/documents is required/);

    const badHeaders = validConfig() as unknown as Record<string, unknown>;
    (badHeaders.sources as Record<string, { source: unknown }>).core!.source = {
      type: "http",
      url: "http://127.0.0.1:4099",
      headers: { Authorization: 42 },
    };
    expect(() => validateConfig(badHeaders)).toThrow(/must be a string/);

    const badCodegen = validConfig() as unknown as Record<string, unknown>;
    (badCodegen.sources as Record<string, { outputs: unknown }>).core!.outputs = {
      codegen: {},
    };
    expect(() => validateConfig(badCodegen)).toThrow(/configFile or generates/);
  });

  it("rejects duplicate output destinations across sources and names both", () => {
    const configPath = path.join(directory, "sdl-bridge.config.json");
    const duplicateSdl: SdlBridgeConfig = {
      sources: {
        alpha: {
          source: { type: "file", path: "a.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
        beta: {
          source: { type: "file", path: "b.graphql" },
          documents: [],
          outputs: { sdl: { path: "./generated/schema.graphql" } },
        },
      },
    };
    expect(() => validateConfig(duplicateSdl, configPath)).toThrow(/alpha/);
    expect(() => validateConfig(duplicateSdl, configPath)).toThrow(/beta/);

    const duplicateCodegen: SdlBridgeConfig = {
      sources: {
        alpha: {
          source: { type: "file", path: "a.graphql" },
          documents: [],
          outputs: {
            sdl: { path: "generated/alpha.graphql" },
            codegen: { generates: { "generated/types.ts": {} } },
          },
        },
        beta: {
          source: { type: "file", path: "b.graphql" },
          documents: [],
          outputs: {
            sdl: { path: "generated/beta.graphql" },
            codegen: { generates: { "generated/types.ts": {} } },
          },
        },
      },
    };
    expect(() => validateConfig(duplicateCodegen, configPath)).toThrow(
      /alpha[\s\S]*beta|beta[\s\S]*alpha/,
    );

    const duplicateCustom: SdlBridgeConfig = {
      sources: {
        alpha: {
          source: { type: "file", path: "a.graphql" },
          documents: [],
          outputs: {
            sdl: { path: "generated/alpha.graphql" },
            custom: { command: "true", outputs: ["generated/custom.txt"] },
          },
        },
        beta: {
          source: { type: "file", path: "b.graphql" },
          documents: [],
          outputs: {
            sdl: { path: "generated/beta.graphql" },
            custom: { command: "true", outputs: ["./generated/custom.txt"] },
          },
        },
      },
    };
    expect(() => validateConfig(duplicateCustom, configPath)).toThrow(/alpha/);
    expect(() => validateConfig(duplicateCustom, configPath)).toThrow(/beta/);

    // Distinct destinations remain valid.
    expect(() =>
      validateConfig(
        {
          sources: {
            alpha: {
              source: { type: "file", path: "a.graphql" },
              documents: [],
              outputs: { sdl: { path: "generated/alpha.graphql" } },
            },
            beta: {
              source: { type: "file", path: "b.graphql" },
              documents: [],
              outputs: { sdl: { path: "generated/beta.graphql" } },
            },
          },
        },
        configPath,
      ),
    ).not.toThrow();
  });

  it("validates validation settings", () => {
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: {
          tagNames: ["gql", "graphql"],
          failOnWarnings: true,
          fragmentAliases: { "fragments.basic": "userBasicFields" },
          requireNamedOperations: true,
          clientDirectives: ["client", "clientOnly"],
          clientSchema: "type Query { mockProducts: [String!]! }",
          rules: {
            noUnusedFragments: "warn",
            loneAnonymousOperation: "off",
            uniqueOperationNames: "error",
          },
        },
      }),
    ).not.toThrow();

    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { fragmentAliases: "nope" },
      }),
    ).toThrow(/fragmentAliases/);
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { fragmentAliases: { basic: 42 } },
      }),
    ).toThrow(/fragmentAliases/);
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { requireNamedOperations: "yes" },
      }),
    ).toThrow(/requireNamedOperations/);
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { clientDirectives: ["client", 42] },
      }),
    ).toThrow(/clientDirectives/);
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { clientSchema: "" },
      }),
    ).toThrow(/clientSchema/);
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { rules: { noUnusedFragments: "sometimes" } },
      }),
    ).toThrow(/noUnusedFragments/);
    expect(() =>
      validateConfig({
        ...validConfig(),
        validation: { rules: "off" },
      }),
    ).toThrow(/validation.rules/);
  });
});
