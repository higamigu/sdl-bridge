import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BridgeCoordinator,
  hashBytes,
  readLockfile,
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
});
