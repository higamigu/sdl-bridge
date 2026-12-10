import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PipelineError,
  runCodegen,
  type CodegenCliModule,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

const CORE_NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

const SCHEMA = "type Query {\n  hello: String!\n}\n";
const DOCUMENT = "query GetHello {\n  hello\n}\n";

async function linkNodeModules(directory: string): Promise<void> {
  await fs.symlink(
    CORE_NODE_MODULES,
    path.join(directory, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function createFakeCli(
  overrides: Partial<CodegenCliModule> = {},
): CodegenCliModule {
  return {
    generate: async () => [],
    ...overrides,
  };
}

describe("runCodegen", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
    await fs.mkdir(path.join(directory, "src"), { recursive: true });
    await fs.writeFile(path.join(directory, "src/query.graphql"), DOCUMENT);
    await fs.writeFile(path.join(directory, "schema.graphql"), SCHEMA);
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("generates valid TypeScript in memory and writes it atomically", async () => {
    await linkNodeModules(directory);
    const artifacts = await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: {
        generates: {
          "generated/types.ts": {
            plugins: ["typescript", "typescript-operations"],
          },
        },
      },
      schemaPath: path.join(directory, "schema.graphql"),
      documents: ["src/**/*.graphql"],
    });

    expect(artifacts).toHaveLength(1);
    const artifact = artifacts[0]!;
    expect(artifact.relativePath).toBe("generated/types.ts");
    expect(path.isAbsolute(artifact.path)).toBe(true);

    const content = await fs.readFile(artifact.path, "utf8");
    expect(content).toContain("export type Query = {");
    expect(content).toContain("GetHelloQuery");
    expect(artifact.hash).toBe(await hashFile(artifact.path));

    // Atomic writes leave no sibling temp files behind.
    expect(await fs.readdir(path.join(directory, "generated"))).toEqual([
      "types.ts",
    ]);
  });

  it("loads a configFile and overrides its schema with the staged SDL path", async () => {
    await linkNodeModules(directory);
    await fs.writeFile(
      path.join(directory, "codegen.ts"),
      `export default {
  schema: "does-not-exist.graphql",
  generates: {
    "generated/from-config.ts": { plugins: ["typescript"] },
  },
};
`,
    );

    const artifacts = await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: { configFile: "codegen.ts", options: { silent: true } },
      schemaPath: path.join(directory, "schema.graphql"),
    });

    expect(artifacts.map((artifact) => artifact.relativePath)).toEqual([
      "generated/from-config.ts",
    ]);
    const content = await fs.readFile(
      path.join(directory, "generated/from-config.ts"),
      "utf8",
    );
    expect(content).toContain("export type Query = {");
    expect(content).toContain("hello");
  });

  it("merges inline generates/options and forces schema, cwd and watch", async () => {
    const calls: Array<{ config: Record<string, unknown>; save: boolean }> = [];
    const cli = createFakeCli({
      generate: async (config, saveToFile) => {
        calls.push({ config, save: saveToFile ?? true });
        return [{ filename: "generated/fake.ts", content: "export const fake = 1;\n" }];
      },
    });
    const writes: Array<{ filePath: string; data: string }> = [];

    const artifacts = await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: {
        generates: { "generated/fake.ts": { plugins: ["typescript"] } },
        options: {
          silent: true,
          ignoreNoDocuments: true,
          schema: "should-be-ignored.graphql",
          watch: true,
          cwd: "nested",
        },
      },
      schemaPath: path.join(directory, "schema.graphql"),
      documents: ["src/**/*.graphql"],
      dependencies: {
        importCodegen: async () => cli,
        writeFile: async (filePath, data) => {
          writes.push({ filePath, data: String(data) });
        },
      },
    });

    expect(calls).toHaveLength(1);
    const config = calls[0]!.config;
    expect(calls[0]!.save).toBe(false);
    expect(config.schema).toBe(path.join(directory, "schema.graphql"));
    expect(config.watch).toBe(false);
    expect(config.silent).toBe(true);
    expect(config.ignoreNoDocuments).toBe(true);
    expect(config.documents).toEqual(["src/**/*.graphql"]);
    expect(config.cwd).toBe(path.join(directory, "nested"));
    expect(artifacts[0]?.relativePath).toBe("nested/generated/fake.ts");
    expect(writes).toEqual([
      {
        filePath: path.join(directory, "nested/generated/fake.ts"),
        data: "export const fake = 1;\n",
      },
    ]);
  });

  it("executes an existing configFile and preserves its documents", async () => {
    const seen: Record<string, unknown>[] = [];
    const cli = createFakeCli({
      loadCodegenConfig: async ({ configFilePath }) => ({
        filepath: configFilePath,
        config: {
          schema: "old.graphql",
          documents: ["docs/**/*.graphql"],
          generates: { "generated/config.ts": { plugins: ["typescript"] } },
          cwd: "custom-cwd",
        },
      }),
      generate: async (config) => {
        seen.push(config);
        return [{ filename: "generated/config.ts", content: "export {};\n" }];
      },
    });

    await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: { configFile: "codegen.ts" },
      schemaPath: path.join(directory, "schema.graphql"),
      documents: ["src/**/*.graphql"],
      dependencies: {
        importCodegen: async () => cli,
        writeFile: async () => undefined,
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.schema).toBe(path.join(directory, "schema.graphql"));
    expect(seen[0]?.documents).toEqual(["docs/**/*.graphql"]);
    expect(seen[0]?.cwd).toBe(path.join(directory, "custom-cwd"));
    expect(seen[0]?.watch).toBe(false);
  });

  it("passes an inline clientSchema to codegen as a second schema", async () => {
    const calls: Record<string, unknown>[] = [];
    const cli = createFakeCli({
      generate: async (config) => {
        calls.push(config);
        return [{ filename: "generated/fake.ts", content: "export {};\n" }];
      },
    });
    const clientSchema = "extend type Query { isFav: Boolean! }";

    await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: { generates: { "generated/fake.ts": { plugins: ["typescript"] } } },
      schemaPath: path.join(directory, "schema.graphql"),
      clientSchema,
      dependencies: {
        importCodegen: async () => cli,
        writeFile: async () => undefined,
      },
    });

    expect(calls[0]?.schema).toEqual([
      path.join(directory, "schema.graphql"),
      clientSchema,
    ]);
  });

  it("resolves a relative clientSchema against configDir when cwd is a subdirectory", async () => {
    const calls: Record<string, unknown>[] = [];
    const cli = createFakeCli({
      generate: async (config) => {
        calls.push(config);
        return [{ filename: "generated/fake.ts", content: "export {};\n" }];
      },
    });

    await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: {
        generates: { "generated/fake.ts": { plugins: ["typescript"] } },
        options: { cwd: "nested" },
      },
      schemaPath: path.join(directory, "schema.graphql"),
      clientSchema: "client.graphql",
      dependencies: {
        importCodegen: async () => cli,
        writeFile: async () => undefined,
      },
    });

    expect(calls[0]?.schema).toEqual([
      path.join(directory, "schema.graphql"),
      path.join(directory, "client.graphql"),
    ]);
  });

  it("generates client fields declared by clientSchema", async () => {
    await linkNodeModules(directory);
    await fs.writeFile(
      path.join(directory, "src/client.graphql"),
      "query ClientHello { hello isFav @client }\n",
    );

    const artifacts = await runCodegen({
      sourceName: "core",
      configDir: directory,
      config: {
        generates: {
          "generated/types.ts": {
            plugins: ["typescript", "typescript-operations"],
          },
        },
      },
      schemaPath: path.join(directory, "schema.graphql"),
      documents: ["src/**/*.graphql"],
      clientSchema: "extend type Query { isFav: Boolean! }",
    });

    const content = await fs.readFile(artifacts[0]!.path, "utf8");
    expect(content).toContain("isFav");
    expect(content).toContain("ClientHelloQuery");
  });

  it("reports the install hint when the optional peer dependency is missing", async () => {
    const promise = runCodegen({
      sourceName: "core",
      configDir: directory,
      config: { generates: { "generated/types.ts": {} } },
      schemaPath: path.join(directory, "schema.graphql"),
      dependencies: {
        importCodegen: async () => {
          throw Object.assign(
            new Error(
              "Cannot find package '@graphql-codegen/cli' imported from /tmp/sdl-bridge",
            ),
            { code: "ERR_MODULE_NOT_FOUND" },
          );
        },
      },
    });

    await expect(promise).rejects.toBeInstanceOf(PipelineError);
    await expect(promise).rejects.toThrow(
      /requires "@graphql-codegen\/cli"[\s\S]*npm i -D @graphql-codegen\/cli/,
    );
  });

  it("generates through the real runner and records POSIX artifact hashes", async () => {
    await linkNodeModules(directory);
    // Import lazily so the workspace source stays the single implementation
    // under test while still exercising the runner integration.
    const { LockfileManager, SourceRunner, hashBytes, readLockfile } =
      await import("@sdl-bridge/core");
    const lockfile = new LockfileManager({
      lockfilePath: path.join(directory, ".sdl-bridge.lock.json"),
      configDir: directory,
    });
    const runner = new SourceRunner({
      sourceName: "core",
      sourceConfig: {
        source: { type: "file", path: "unused.graphql" },
        documents: ["src/**/*.graphql"],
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
      },
      configDir: directory,
      lockfile,
    });

    const schemaBytes = new TextEncoder().encode(SCHEMA);
    const result = await runner.sync({
      bytes: schemaBytes,
      hash: hashBytes(schemaBytes),
    });
    expect(result.status).toBe("written");

    const lockEntry = (
      await readLockfile(path.join(directory, ".sdl-bridge.lock.json"))
    ).sources.core;
    expect(lockEntry?.artifacts["generated/schema.graphql"]).toBe(
      hashBytes(SCHEMA),
    );
    const generatedPath = path.join(directory, "generated/types.ts");
    expect(lockEntry?.artifacts["generated/types.ts"]).toBe(
      await hashFile(generatedPath),
    );
    for (const storedPath of Object.keys(lockEntry?.artifacts ?? {})) {
      expect(storedPath.includes("\\")).toBe(false);
      expect(path.isAbsolute(storedPath)).toBe(false);
    }
  });
});

async function hashFile(filePath: string): Promise<string> {
  const { hashBytes } = await import("@sdl-bridge/core");
  return hashBytes(await fs.readFile(filePath));
}
