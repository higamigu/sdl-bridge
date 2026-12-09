import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { build, createServer } from "vite";
import sdlBridgeVite from "@sdl-bridge/unplugin/vite";
import type {
  SdlBridgeCoordinatorFactory,
  SdlBridgeValidateHook,
} from "@sdl-bridge/unplugin";
import {
  createTempDir,
  removeTempDir,
  sleep,
  waitFor,
} from "../../../test-utils/helpers.js";

const SCHEMA = "type Query {\n  hello: String!\n}\n";

async function writeProject(directory: string): Promise<string> {
  const configPath = path.join(directory, "sdl-bridge.config.json");
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      {
        sources: {
          core: {
            source: { type: "file", path: "schema.graphql" },
            documents: [],
            outputs: { sdl: { path: "generated/schema.graphql" } },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  await fs.writeFile(path.join(directory, "schema.graphql"), SCHEMA);
  return configPath;
}

function spyCoordinator(): {
  calls: string[];
  factory: SdlBridgeCoordinatorFactory;
} {
  const calls: string[] = [];
  return {
    calls,
    factory: () => ({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
    }),
  };
}

describe("@sdl-bridge/unplugin", () => {
  let directory: string;
  let configPath: string;

  beforeEach(async () => {
    directory = await createTempDir();
    configPath = await writeProject(directory);
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("starts the watcher once on Vite dev boot and stops it on server close", async () => {
    const { calls, factory } = spyCoordinator();
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");

    const server = await createServer({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [
        sdlBridgeVite({
          configPath,
          logLevel: "silent",
          createCoordinator: factory,
        }),
      ],
      server: { middlewareMode: false, port: 0 },
    });

    try {
      await server.listen();
      await waitFor(() => calls.includes("start"), {
        message: "dev watcher did not start",
      });
      expect(calls.filter((call) => call === "start")).toHaveLength(1);
      expect(process.listenerCount("SIGINT")).toBeGreaterThanOrEqual(
        sigintBefore + 1,
      );
      expect(process.listenerCount("SIGTERM")).toBeGreaterThanOrEqual(
        sigtermBefore + 1,
      );
    } finally {
      await server.close();
    }

    await waitFor(() => calls.includes("stop"), {
      message: "dev watcher did not stop",
    });
    expect(calls.filter((call) => call === "stop")).toHaveLength(1);
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  });

  it("boots a real BridgeCoordinator watcher and stops it on Vite shutdown", async () => {
    const schemaPath = path.join(directory, "schema.graphql");
    const outputPath = path.join(directory, "generated/schema.graphql");
    const server = await createServer({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [sdlBridgeVite({ configPath, logLevel: "silent" })],
      server: { middlewareMode: false, port: 0 },
    });

    try {
      await server.listen();
      expect(await fs.readFile(outputPath, "utf8")).toBe(SCHEMA);

      const updated = "type Query {\n  hello: String!\n  added: Int\n}\n";
      await fs.writeFile(schemaPath, updated);
      await waitFor(
        async () => (await fs.readFile(outputPath, "utf8")) === updated,
        { message: "file watcher did not regenerate the SDL snapshot" },
      );
    } finally {
      await server.close();
    }

    const afterClose = "type Query {\n  afterClose: Boolean\n}\n";
    await fs.writeFile(schemaPath, afterClose);
    await sleep(400);
    expect(await fs.readFile(outputPath, "utf8")).not.toBe(afterClose);
  });

  it("stays inactive during Vite dev when watchInDev is false", async () => {
    const { calls, factory } = spyCoordinator();
    const validate = vi.fn<SdlBridgeValidateHook>(async () => ({ ok: true }));

    const server = await createServer({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [
        sdlBridgeVite({
          configPath,
          watchInDev: false,
          validateOnBuild: true,
          logLevel: "silent",
          createCoordinator: factory,
          validate,
        }),
      ],
      server: { middlewareMode: false, port: 0 },
    });

    try {
      await server.listen();
      await sleep(50);
      expect(calls).toEqual([]);
      expect(validate).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("is completely inactive for production builds when validateOnBuild is false", async () => {
    const { calls, factory } = spyCoordinator();
    const validate = vi.fn<SdlBridgeValidateHook>(async () => ({ ok: true }));
    const entry = path.join(directory, "entry.js");
    await fs.writeFile(entry, "export const value = 1;\n");

    await build({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [
        sdlBridgeVite({
          configPath,
          logLevel: "silent",
          createCoordinator: factory,
          validate,
        }),
      ],
      build: {
        write: false,
        lib: { entry, formats: ["es"], fileName: "bundle" },
      },
    });

    expect(calls).toEqual([]);
    expect(validate).not.toHaveBeenCalled();
  });

  it("runs the injected offline validator once during build when enabled", async () => {
    const validate = vi.fn<SdlBridgeValidateHook>(async () => ({ ok: true }));
    const entry = path.join(directory, "entry.js");
    await fs.writeFile(entry, "export const value = 1;\n");

    await build({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [
        sdlBridgeVite({
          configPath,
          validateOnBuild: true,
          logLevel: "silent",
          validate,
        }),
      ],
      build: {
        write: false,
        lib: { entry, formats: ["es"], fileName: "bundle" },
      },
    });

    expect(validate).toHaveBeenCalledTimes(1);
    const loaded = validate.mock.calls[0]?.[0];
    expect(loaded?.config.sources.core).toBeDefined();
    expect(loaded?.configPath).toBe(configPath);
  });

  it("runs the real @sdl-bridge/core validator during build when enabled", async () => {
    await fs.mkdir(path.join(directory, "generated"), { recursive: true });
    await fs.writeFile(path.join(directory, "generated/schema.graphql"), SCHEMA);
    await fs.mkdir(path.join(directory, "src"), { recursive: true });
    await fs.writeFile(
      path.join(directory, "src/query.ts"),
      "const q = gql`query Q { hello }`;\n",
    );
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          sources: {
            core: {
              source: { type: "file", path: "schema.graphql" },
              documents: ["src/**/*.ts"],
              outputs: { sdl: { path: "generated/schema.graphql" } },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const entry = path.join(directory, "entry.js");
    await fs.writeFile(entry, "export const value = 1;\n");

    await expect(
      build({
        configFile: false,
        root: directory,
        logLevel: "silent",
        plugins: [
          sdlBridgeVite({
            configPath,
            validateOnBuild: true,
            watchInDev: false,
            logLevel: "silent",
          }),
        ],
        build: {
          write: false,
          lib: { entry, formats: ["es"], fileName: "bundle" },
        },
      }),
    ).resolves.toBeDefined();
  });

  it("fails a real-validator build with the exact document coordinates", async () => {
    await fs.mkdir(path.join(directory, "generated"), { recursive: true });
    await fs.writeFile(path.join(directory, "generated/schema.graphql"), SCHEMA);
    await fs.mkdir(path.join(directory, "src"), { recursive: true });
    await fs.writeFile(
      path.join(directory, "src/query.ts"),
      "const q = gql`query Q { nope }`;\n",
    );
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          sources: {
            core: {
              source: { type: "file", path: "schema.graphql" },
              documents: ["src/**/*.ts"],
              outputs: { sdl: { path: "generated/schema.graphql" } },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const entry = path.join(directory, "entry.js");
    await fs.writeFile(entry, "export const value = 1;\n");

    const promise = build({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [
        sdlBridgeVite({
          configPath,
          validateOnBuild: true,
          watchInDev: false,
          logLevel: "silent",
        }),
      ],
      build: {
        write: false,
        lib: { entry, formats: ["es"], fileName: "bundle" },
      },
    });

    await expect(promise).rejects.toThrow(
      /src\/query\.ts:1:25: Cannot query field "nope" on type "Query"\./,
    );
  });

  it("fails the build with file:line:column when validation reports errors", async () => {
    const validate = vi.fn<SdlBridgeValidateHook>(async () => ({
      ok: false,
      errors: [
        {
          file: "src/query.ts",
          line: 3,
          column: 7,
          message: 'Cannot query field "nope" on type "Query".',
        },
      ],
    }));
    const entry = path.join(directory, "entry.js");
    await fs.writeFile(entry, "export const value = 1;\n");

    const promise = build({
      configFile: false,
      root: directory,
      logLevel: "silent",
      plugins: [
        sdlBridgeVite({
          configPath,
          validateOnBuild: true,
          logLevel: "silent",
          validate,
        }),
      ],
      build: {
        write: false,
        lib: { entry, formats: ["es"], fileName: "bundle" },
      },
    });

    await expect(promise).rejects.toThrow(
      /src\/query\.ts:3:7: Cannot query field "nope" on type "Query"\./,
    );
  });

  it("exports bundler-specific factories from every subpath", async () => {
    const [vite, webpack, rspack, rollup] = await Promise.all([
      import("@sdl-bridge/unplugin/vite"),
      import("@sdl-bridge/unplugin/webpack"),
      import("@sdl-bridge/unplugin/rspack"),
      import("@sdl-bridge/unplugin/rollup"),
    ]);

    expect(typeof vite.default).toBe("function");
    expect(typeof webpack.default).toBe("function");
    expect(typeof rspack.default).toBe("function");
    expect(typeof rollup.default).toBe("function");
    expect(pluginName(vite.default({}))).toBe("sdl-bridge");
    expect(typeof webpack.default({}).apply).toBe("function");
    expect(typeof rspack.default({}).apply).toBe("function");
    expect(pluginName(rollup.default({}))).toBe("sdl-bridge");
  });
});

function pluginName(plugin: unknown): unknown {
  if (Array.isArray(plugin)) {
    return (plugin[0] as { name?: unknown } | undefined)?.name;
  }
  return (plugin as { name?: unknown }).name;
}
