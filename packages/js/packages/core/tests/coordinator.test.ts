import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BridgeCoordinator,
  DocumentWatcher,
  FileConnector,
  check,
  hashBytes,
  readLockfile,
  type Logger,
  type SdlBridgeConfig,
} from "@sdl-bridge/core";
import {
  createTempDir,
  removeTempDir,
  sleep,
  startHttpServer,
  waitFor,
} from "../../../test-utils/helpers.js";

function configFor(
  sources: SdlBridgeConfig["sources"],
): SdlBridgeConfig {
  return { sources };
}

describe("BridgeCoordinator", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  function coordinatorFor(
    config: SdlBridgeConfig,
    extra: Partial<ConstructorParameters<typeof BridgeCoordinator>[0]> = {},
  ): BridgeCoordinator {
    return new BridgeCoordinator({
      config,
      configPath: path.join(directory, "sdl-bridge.config.json"),
      configDir: directory,
      logger: "silent",
      fileDebounceMs: 20,
      ...extra,
    });
  }

  it("runs sources in parallel with isolated failures and a shared lockfile", async () => {
    const goodPath = path.join(directory, "good.graphql");
    await fs.writeFile(goodPath, "type Query { good: Boolean }\n");

    const coordinator = coordinatorFor(
      configFor({
        good: {
          source: { type: "file", path: "good.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/good.graphql" } },
        },
        broken: {
          source: { type: "file", path: "missing.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/broken.graphql" } },
        },
      }),
    );

    const results = await coordinator.sync();
    const byName = new Map(results.map((result) => [result.source, result]));
    expect(byName.get("good")?.ok).toBe(true);
    expect(byName.get("good")?.result?.status).toBe("written");
    expect(byName.get("broken")?.ok).toBe(false);
    expect(byName.get("broken")?.error).toBeInstanceOf(Error);

    let lockfile = await readLockfile(path.join(directory, ".sdl-bridge.lock.json"));
    expect(lockfile.sources.good?.sdlHash).toBe(
      hashBytes("type Query { good: Boolean }\n"),
    );
    expect(lockfile.sources.broken).toBeUndefined();

    await fs.writeFile(
      path.join(directory, "missing.graphql"),
      "type Query { recovered: Boolean }\n",
    );
    const recovered = await coordinator.sync();
    const recoveredByName = new Map(
      recovered.map((result) => [result.source, result]),
    );
    expect(recoveredByName.get("broken")?.ok).toBe(true);
    expect(recoveredByName.get("broken")?.result?.status).toBe("written");
    // The good source short-circuits without rewriting.
    expect(recoveredByName.get("good")?.result?.status).toBe("unchanged");

    lockfile = await readLockfile(path.join(directory, ".sdl-bridge.lock.json"));
    expect(Object.keys(lockfile.sources).sort()).toEqual(["broken", "good"]);
  });

  it("routes --ci to ciSource and keeps local source untouched", async () => {
    const publisherPath = path.join(directory, "publisher.graphql");
    await fs.writeFile(publisherPath, "type Query { ci: Boolean }\n");

    const coordinator = coordinatorFor(
      configFor({
        core: {
          source: { type: "file", path: "missing-local.graphql" },
          ciSource: { type: "file", path: "publisher.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      }),
    );

    const normal = await coordinator.sync();
    expect(normal[0]?.ok).toBe(false);
    await expect(
      fs.access(path.join(directory, "generated/schema.graphql")),
    ).rejects.toBeInstanceOf(Error);

    const ci = await coordinator.sync({ ci: true });
    expect(ci[0]?.ok).toBe(true);
    expect(await fs.readFile(
      path.join(directory, "generated/schema.graphql"),
      "utf8",
    )).toBe("type Query { ci: Boolean }\n");
  });

  it("handles ETag 304s and forces a refetch when local artifacts were removed", async () => {
    const sdl = "type Query { hello: String! }\n";
    const hash = hashBytes(sdl);
    const server = await startHttpServer((req, res) => {
      if (req.url !== "/v1/schema.graphql") {
        res.writeHead(404).end();
        return;
      }
      const etag = `"sha256-${hash}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag, "X-SDL-Hash": hash });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        ETag: etag,
        "X-SDL-Hash": hash,
      });
      res.end(sdl);
    });
    try {
      const coordinator = coordinatorFor(
        configFor({
          core: {
            source: { type: "http", url: server.url, timeoutMs: 1_000 },
            documents: [],
            outputs: { sdl: { path: "generated/schema.graphql" } },
          },
        }),
      );

      const first = await coordinator.sync();
      expect(first[0]?.result?.status).toBe("written");
      const outputPath = path.join(directory, "generated/schema.graphql");
      expect(await fs.readFile(outputPath, "utf8")).toBe(sdl);

      const second = await coordinator.sync();
      expect(second[0]?.result?.status).toBe("unchanged");
      expect(server.requests).toHaveLength(2);

      await fs.unlink(outputPath);
      const repaired = await coordinator.sync();
      expect(repaired[0]?.result?.status).toBe("written");
      expect(await fs.readFile(outputPath, "utf8")).toBe(sdl);
      // One conditional 304 followed by one forced 200 for the repair.
      expect(server.requests).toHaveLength(4);
    } finally {
      await server.close();
    }
  });

  it("starts file watchers, syncs changes, and shuts down cleanly", async () => {
    const inputPath = path.join(directory, "input.graphql");
    const outputPath = path.join(directory, "generated", "schema.graphql");
    await fs.writeFile(inputPath, "type Query { first: Boolean }\n");

    const coordinator = coordinatorFor(
      configFor({
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      }),
    );

    await coordinator.start();
    await waitFor(async () => {
      try {
        return (await fs.readFile(outputPath, "utf8")).includes("first");
      } catch {
        return false;
      }
    });

    await fs.writeFile(inputPath, "type Query { second: Boolean }\n");
    await waitFor(async () => {
      try {
        return (await fs.readFile(outputPath, "utf8")).includes("second");
      } catch {
        return false;
      }
    });

    await coordinator.stop();
    await fs.writeFile(inputPath, "type Query { third: Boolean }\n");
    await sleep(150);
    expect(await fs.readFile(outputPath, "utf8")).toBe(
      "type Query { second: Boolean }\n",
    );
  });

  it("regenerates codegen when a document changes even if the backend is unchanged", async () => {
    const sdl = "type Query {\n  hello: String!\n}\n";
    const hash = hashBytes(sdl);
    const server = await startHttpServer((request, response) => {
      if (request.url !== "/schema.graphql") {
        response.writeHead(404);
        response.end();
        return;
      }
      const etag = `"sha256-${hash}"`;
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { ETag: etag });
        response.end();
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        ETag: etag,
      });
      response.end(sdl);
    });

    const queryPath = path.join(directory, "src/query.ts");
    await fs.mkdir(path.dirname(queryPath), { recursive: true });
    await fs.writeFile(
      queryPath,
      'import { gql } from "graphql-tag";\nexport const Q = gql`query Hello { hello }`;\n',
    );

    const coordinator = coordinatorFor(
      configFor({
        core: {
          source: {
            type: "http",
            url: `${server.url}/schema.graphql`,
            pollIntervalMs: 60_000,
          },
          documents: ["src/**/*.ts"],
          outputs: {
            sdl: { path: "generated/schema.graphql" },
            codegen: { generates: { "generated/types.ts": {} } },
          },
        },
      }),
      {
        runnerDependencies: {
          codegen: {
            importCodegen: async () => ({
              generate: async () => [
                {
                  filename: "generated/types.ts",
                  content: await fs.readFile(queryPath, "utf8"),
                },
              ],
            }),
          },
        },
      },
    );

    try {
      await coordinator.start();
      const generatedPath = path.join(directory, "generated/types.ts");
      await waitFor(async () => {
        try {
          return (await fs.readFile(generatedPath, "utf8")).includes("query Hello ");
        } catch {
          return false;
        }
      });
      const requestsAfterStart = server.requests.length;
      expect(requestsAfterStart).toBe(1);

      await fs.writeFile(
        queryPath,
        'import { gql } from "graphql-tag";\nexport const Q = gql`query HelloAgain { hello }`;\n',
      );
      await waitFor(
        async () => {
          try {
            return (await fs.readFile(generatedPath, "utf8")).includes(
              "query HelloAgain",
            );
          } catch {
            return false;
          }
        },
        { timeoutMs: 10_000, message: "document watcher did not regenerate types" },
      );
      // The regeneration used the cached local SDL, not a new backend fetch.
      expect(server.requests).toHaveLength(requestsAfterStart);
    } finally {
      await coordinator.stop();
      await server.close();
    }
  }, 30_000);

  describe.each([
    ["file", { type: "file", path: "up.graphql" }],
    ["command", { type: "command", cmd: "cat up.graphql" }],
  ] as const)("%s source with CRLF line endings", (_type, source) => {
    const sdl = "type Query {\n  hello: String\n}\n";
    const crlf = sdl.replaceAll("\n", "\r\n");
    const config = configFor({
      up: { source, documents: [], outputs: { sdl: { path: "schema.graphql" } } },
    });
    const write = (file: string, content: string): Promise<void> =>
      fs.writeFile(path.join(directory, file), content);
    const lockfile = async () =>
      readLockfile(path.join(directory, ".sdl-bridge.lock.json"));
    const codes = async () =>
      (await check({ config, configDir: directory })).diagnostics.map(({ code }) => code);

    it("is not drift after a checkout that converts line endings", async () => {
      await write("up.graphql", sdl);
      await coordinatorFor(config).sync();
      const before = await lockfile();

      await write("up.graphql", crlf);
      await write("schema.graphql", crlf);
      expect(await codes()).toEqual([]);
      const [synced] = await coordinatorFor(config).sync();
      expect(synced?.result?.status).toBe("unchanged");
      expect(await lockfile()).toEqual(before);

      await write("up.graphql", crlf.replace("hello", "changed"));
      expect(await codes()).toEqual(["STALE_SOURCE"]);
    });

    it("records a hash that does not depend on the checkout", async () => {
      await write("up.graphql", crlf);
      await coordinatorFor(config).sync();
      expect((await lockfile()).sources.up?.sdlHash).toBe(hashBytes(sdl));
      expect(await fs.readFile(path.join(directory, "schema.graphql"), "utf8")).toBe(sdl);
    });

    it("still accepts a lockfile with the hash of the CRLF bytes", async () => {
      await write("up.graphql", crlf);
      await coordinatorFor(config).sync();
      const lock = await lockfile();
      lock.sources.up!.sdlHash = hashBytes(crlf);
      await write(".sdl-bridge.lock.json", JSON.stringify(lock));
      expect(await codes()).toEqual([]);
    });
  });

  it("keeps the schema hash when a document changes on a CRLF checkout", async () => {
    const sdl = "type Query {\n  hello: String!\n}\n";
    const etag = `"sha256-${hashBytes(sdl)}"`;
    const server = await startHttpServer((request, response) => {
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { ETag: etag }).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "text/plain", ETag: etag });
      response.end(sdl);
    });
    const queryPath = path.join(directory, "src/query.graphql");
    await fs.mkdir(path.dirname(queryPath), { recursive: true });
    await fs.writeFile(queryPath, "query First { hello }\n");

    const coordinator = coordinatorFor(
      configFor({
        core: {
          source: {
            type: "http",
            url: `${server.url}/schema.graphql`,
            pollIntervalMs: 60_000,
          },
          documents: ["src/**/*.graphql"],
          outputs: {
            sdl: { path: "generated/schema.graphql" },
            codegen: { generates: { "generated/types.ts": {} } },
          },
        },
      }),
      {
        runnerDependencies: {
          codegen: {
            importCodegen: async () => ({
              generate: async () => [
                {
                  filename: "generated/types.ts",
                  content: await fs.readFile(queryPath, "utf8"),
                },
              ],
            }),
          },
        },
      },
    );

    try {
      await coordinator.sync();
      await fs.writeFile(
        path.join(directory, "generated/schema.graphql"),
        sdl.replaceAll("\n", "\r\n"),
      );
      await coordinator.start();
      const lockfilePath = path.join(directory, ".sdl-bridge.lock.json");
      const before = (await readLockfile(lockfilePath)).sources.core;

      await fs.writeFile(queryPath, "query Second { hello }\n");
      await waitFor(
        async () =>
          (await readLockfile(lockfilePath)).sources.core?.inputsHash !==
          before?.inputsHash,
        { timeoutMs: 10_000, message: "document watcher did not regenerate" },
      );
      expect((await readLockfile(lockfilePath)).sources.core?.sdlHash).toBe(
        hashBytes(sdl),
      );
    } finally {
      await coordinator.stop();
      await server.close();
    }
  }, 30_000);

  it("regenerates codegen when a file-backed clientSchema changes", async () => {
    const sdl = "type Query {\n  hello: String!\n}\n";
    const hash = hashBytes(sdl);
    const server = await startHttpServer((request, response) => {
      if (request.url !== "/schema.graphql") {
        response.writeHead(404);
        response.end();
        return;
      }
      const etag = `"sha256-${hash}"`;
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { ETag: etag });
        response.end();
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        ETag: etag,
      });
      response.end(sdl);
    });

    const clientSchemaPath = path.join(directory, "schema/client.graphql");
    await fs.mkdir(path.dirname(clientSchemaPath), { recursive: true });
    await fs.writeFile(clientSchemaPath, "directive @oneOf on INPUT_OBJECT\n");

    const coordinator = coordinatorFor(
      {
        ...configFor({
          core: {
            source: {
              type: "http",
              url: `${server.url}/schema.graphql`,
              pollIntervalMs: 60_000,
            },
            // No documents: the client schema alone must keep the watcher alive.
            documents: [],
            outputs: {
              sdl: { path: "generated/schema.graphql" },
              codegen: { generates: { "generated/types.ts": {} } },
            },
          },
        }),
        validation: { clientSchema: "schema/client.graphql" },
      },
      {
        runnerDependencies: {
          codegen: {
            importCodegen: async () => ({
              generate: async () => [
                {
                  filename: "generated/types.ts",
                  content: `// ${await fs.readFile(clientSchemaPath, "utf8")}`,
                },
              ],
            }),
          },
        },
      },
    );

    try {
      await coordinator.start();
      const generatedPath = path.join(directory, "generated/types.ts");
      await waitFor(async () => {
        try {
          return (await fs.readFile(generatedPath, "utf8")).includes("@oneOf");
        } catch {
          return false;
        }
      });
      const requestsAfterStart = server.requests.length;

      await fs.writeFile(
        clientSchemaPath,
        "directive @twoOf on INPUT_OBJECT\n",
      );
      await waitFor(
        async () => {
          try {
            return (await fs.readFile(generatedPath, "utf8")).includes("@twoOf");
          } catch {
            return false;
          }
        },
        {
          timeoutMs: 10_000,
          message: "client schema watcher did not regenerate types",
        },
      );
      // Regeneration used the cached local SDL, not a new backend fetch.
      expect(server.requests).toHaveLength(requestsAfterStart);
    } finally {
      await coordinator.stop();
      await server.close();
    }
  }, 30_000);

  it("validates selected source names", async () => {
    const coordinator = coordinatorFor(
      configFor({
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: [],
          outputs: { sdl: { path: "schema.graphql" } },
        },
      }),
      { sourceNames: ["nope"] },
    );
    await expect(coordinator.sync()).rejects.toThrow(/Unknown source: nope/);
  });

  function codegenCoordinatorFor(): BridgeCoordinator {
    return coordinatorFor(
      configFor({
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: ["src/**/*.ts"],
          outputs: {
            sdl: { path: "generated/schema.graphql" },
            codegen: { generates: { "generated/types.ts": {} } },
          },
        },
      }),
      {
        runnerDependencies: {
          codegen: {
            importCodegen: async () => ({ generate: async () => [] }),
          },
        },
      },
    );
  }

  it("watches a file-backed clientSchema in a glob-magic directory without widening above configDir", async () => {
    const magicRoot = await createTempDir();
    const magicConfigDir = path.join(magicRoot, "work (2026)");
    await fs.mkdir(magicConfigDir, { recursive: true });
    const inputPath = path.join(magicConfigDir, "input.graphql");
    await fs.writeFile(inputPath, "type Query { hello: String }\n");
    const clientSchemaPath = path.join(magicConfigDir, "client.graphql");
    await fs.writeFile(clientSchemaPath, "directive @oneOf on INPUT_OBJECT\n");
    const outsidePath = path.join(magicRoot, "outside.graphql");
    await fs.writeFile(outsidePath, "type Outside { b: Boolean }\n");

    const debugMessages: string[] = [];
    const logger: Logger = {
      error: () => undefined,
      warn: () => undefined,
      info: () => undefined,
      debug: (message: string) => {
        debugMessages.push(message);
      },
    };
    const coordinator = new BridgeCoordinator({
      config: {
        ...configFor({
          core: {
            source: { type: "file", path: "input.graphql" },
            documents: [],
            outputs: {
              sdl: { path: "generated/schema.graphql" },
              codegen: { generates: { "generated/types.ts": {} } },
            },
          },
        }),
        validation: { clientSchema: "client.graphql" },
      },
      configPath: path.join(magicConfigDir, "sdl-bridge.config.json"),
      configDir: magicConfigDir,
      logger,
      fileDebounceMs: 20,
      runnerDependencies: {
        codegen: {
          importCodegen: async () => ({ generate: async () => [] }),
        },
      },
    });

    try {
      await coordinator.start();
      const documentChanges = (): number =>
        debugMessages.filter((message) => message.includes("documents changed"))
          .length;
      const before = documentChanges();

      await fs.writeFile(outsidePath, "type Outside { changed: Boolean }\n");
      await sleep(150);
      expect(documentChanges()).toBe(before);

      await fs.writeFile(clientSchemaPath, "directive @twoOf on INPUT_OBJECT\n");
      await waitFor(() => documentChanges() > before, {
        timeoutMs: 5_000,
        message: "literal clientSchema edit did not trigger regeneration",
      });
    } finally {
      await coordinator.stop();
      await removeTempDir(magicRoot);
    }
  });

  it("starts the document watcher before connector.start() completes", async () => {
    const inputPath = path.join(directory, "input.graphql");
    await fs.writeFile(inputPath, "type Query { hello: String }\n");
    const documentPath = path.join(directory, "src/query.ts");
    await fs.mkdir(path.dirname(documentPath), { recursive: true });
    await fs.writeFile(documentPath, "query First { hello }\n");

    const coordinator = codegenCoordinatorFor();
    const order: string[] = [];
    const originalDocumentStart = DocumentWatcher.prototype.start;
    vi.spyOn(DocumentWatcher.prototype, "start").mockImplementation(
      async function (this: DocumentWatcher) {
        order.push("document-watcher");
        return originalDocumentStart.call(this);
      },
    );
    vi.spyOn(FileConnector.prototype, "start").mockImplementation(async () => {
      order.push("connector");
      await sleep(10);
    });

    try {
      await coordinator.start();
      expect(order).toEqual(["document-watcher", "connector"]);
    } finally {
      await coordinator.stop();
    }
  });

  it("stops the document watcher when connector.start() rejects", async () => {
    const inputPath = path.join(directory, "input.graphql");
    await fs.writeFile(inputPath, "type Query { hello: String }\n");
    const documentPath = path.join(directory, "src/query.ts");
    await fs.mkdir(path.dirname(documentPath), { recursive: true });
    await fs.writeFile(documentPath, "query First { hello }\n");

    const coordinator = codegenCoordinatorFor();
    let startedWatcher: DocumentWatcher | undefined;
    const stoppedWatchers: DocumentWatcher[] = [];
    const originalDocumentStart = DocumentWatcher.prototype.start;
    const originalDocumentStop = DocumentWatcher.prototype.stop;
    vi.spyOn(DocumentWatcher.prototype, "start").mockImplementation(
      async function (this: DocumentWatcher) {
        startedWatcher = this;
        return originalDocumentStart.call(this);
      },
    );
    vi.spyOn(DocumentWatcher.prototype, "stop").mockImplementation(
      async function (this: DocumentWatcher) {
        stoppedWatchers.push(this);
        return originalDocumentStop.call(this);
      },
    );
    vi.spyOn(FileConnector.prototype, "start").mockRejectedValue(
      new Error("connector exploded"),
    );

    try {
      await coordinator.start();
      expect(startedWatcher).toBeInstanceOf(DocumentWatcher);
      expect(stoppedWatchers).toEqual([startedWatcher]);
    } finally {
      await coordinator.stop();
    }
  });
});
