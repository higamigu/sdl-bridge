import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  check,
  hashBytes,
  type SdlBridgeConfig,
  type SourceConfig,
  type SourceEndpoint,
  type StalePolicy,
  type ValidationConfig,
} from "@sdl-bridge/core";
import {
  createTempDir,
  removeTempDir,
  startHttpServer,
  type TestHttpServer,
} from "../../../test-utils/helpers.js";

const SCHEMA_V1 = "type Query {\n  hello: String!\n}\n";
const SCHEMA_V2 = "type Query {\n  hello: String!\n  added: Int\n}\n";

interface SetupOptions {
  source?: SourceEndpoint;
  ciSource?: SourceEndpoint;
  documents?: Record<string, string>;
  sdl?: string;
  sdlPath?: string;
  /** Content written to a file source, or null to leave it missing. */
  probeSdl?: string | null;
  /** Lockfile sdlHash; null skips writing a lockfile entry. */
  lockHash?: string | null;
  artifacts?: Record<string, string>;
  stalePolicy?: StalePolicy;
  tamperCheck?: boolean;
  validation?: ValidationConfig;
}

describe("guard/check", () => {
  let directory: string;
  const servers: TestHttpServer[] = [];

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
    await removeTempDir(directory);
  });

  async function write(relativePath: string, content: string): Promise<void> {
    const absolute = path.join(directory, relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
  }

  async function writeLockfile(
    entries: Record<
      string,
      { sdlHash: string; sdlPath: string; artifacts?: Record<string, string> }
    >,
  ): Promise<void> {
    const sources = Object.fromEntries(
      Object.entries(entries).map(([name, entry]) => [
        name,
        {
          sdlHash: entry.sdlHash,
          sdlPath: entry.sdlPath,
          updatedAt: "2026-01-01T00:00:00.000Z",
          artifacts: entry.artifacts ?? {},
        },
      ]),
    );
    await write(
      ".sdl-bridge.lock.json",
      `${JSON.stringify({ lockfileVersion: 1, sources }, null, 2)}\n`,
    );
  }

  async function setup(options: SetupOptions = {}): Promise<SdlBridgeConfig> {
    const sdl = options.sdl ?? SCHEMA_V1;
    const sdlPath = options.sdlPath ?? "generated/schema.graphql";
    const source = options.source ?? { type: "file", path: "input.graphql" };
    await write(sdlPath, sdl);

    if (source.type === "file" && options.probeSdl !== null) {
      await write(source.path, options.probeSdl ?? sdl);
    }
    for (const [file, content] of Object.entries(options.documents ?? {})) {
      await write(file, content);
    }

    const lockHash =
      options.lockHash === undefined ? hashBytes(sdl) : options.lockHash;
    if (lockHash !== null) {
      await writeLockfile({
        core: { sdlHash: lockHash, sdlPath, artifacts: options.artifacts ?? {} },
      });
    }

    const sourceConfig: SourceConfig = {
      source,
      ...(options.ciSource === undefined ? {} : { ciSource: options.ciSource }),
      documents: Object.keys(options.documents ?? {}),
      outputs: { sdl: { path: sdlPath } },
      ...(options.stalePolicy === undefined
        ? {}
        : { stalePolicy: options.stalePolicy }),
    };
    return {
      ...(options.stalePolicy === undefined
        ? {}
        : { stalePolicy: options.stalePolicy }),
      ...(options.tamperCheck === undefined
        ? {}
        : { tamperCheck: options.tamperCheck }),
      ...(options.validation === undefined
        ? {}
        : { validation: options.validation }),
      sources: { core: sourceConfig },
    };
  }

  async function v1Server(options: {
    status: "ready" | "error" | "initializing";
    healthHash: string | null;
    sdl: string;
    etagHash: string;
  }): Promise<TestHttpServer> {
    const server = await startHttpServer((request, response) => {
      if (request.url === "/v1/health") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            protocolVersion: 1,
            sourceId: "core",
            status: options.status,
            hash: options.healthHash,
          }),
        );
        return;
      }
      if (request.url === "/v1/schema.graphql") {
        if (
          request.headers["if-none-match"] === `"sha256-${options.etagHash}"`
        ) {
          response.writeHead(304, {
            ETag: `"sha256-${options.etagHash}"`,
          });
          response.end();
          return;
        }
        response.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          ETag: `"sha256-${options.etagHash}"`,
        });
        response.end(options.sdl);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    servers.push(server);
    return server;
  }

  it("passes when validation, tamper check, and stale policy all pass", async () => {
    const config = await setup({
      documents: { "src/query.graphql": "query Q {\n  hello\n}\n" },
      stalePolicy: "strict",
    });
    const report = await check(config, { configDir: directory });
    expect(report.exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.diagnostics).toEqual([]);
  });

  it("is always-on: invalid operations fail with exit 1 even when stalePolicy is off", async () => {
    const config = await setup({
      documents: { "src/query.graphql": "query Q {\n  missingField\n}\n" },
      stalePolicy: "off",
    });
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(1);
    expect(report.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "INVALID_OPERATION",
    );
  });

  it("detects modified and missing tracked artifacts with exit 3", async () => {
    const artifacts = {
      "generated/schema.graphql": hashBytes(SCHEMA_V1),
      "generated/types.ts": hashBytes("original"),
    };
    const config = await setup({
      artifacts,
      stalePolicy: "off",
    });
    await write("generated/types.ts", "original");
    expect(
      (
        await check({
          config,
          configDir: directory,
        })
      ).exitCode,
    ).toBe(0);

    await write("generated/types.ts", "tampered");
    const tampered = await check({ config, configDir: directory });
    expect(tampered.exitCode).toBe(3);
    expect(
      tampered.diagnostics.find(
        (diagnostic) => diagnostic.code === "TAMPERED_ARTIFACT",
      ),
    ).toMatchObject({ file: "generated/types.ts", severity: "error" });

    await fs.rm(path.join(directory, "generated/types.ts"));
    const missing = await check({ config, configDir: directory });
    expect(missing.exitCode).toBe(3);
    expect(
      missing.diagnostics.find(
        (diagnostic) => diagnostic.code === "MISSING_ARTIFACT",
      ),
    ).toMatchObject({ file: "generated/types.ts" });
  });

  it("accepts CRLF-converted text artifacts but still detects real edits", async () => {
    const content = "line one\nline two\n";
    const artifacts = {
      "generated/schema.graphql": hashBytes(SCHEMA_V1),
      "generated/types.ts": hashBytes(content),
    };
    const config = await setup({
      artifacts,
      stalePolicy: "off",
    });

    // Simulate a Windows `core.autocrlf=true` checkout.
    await write("generated/types.ts", content.replaceAll("\n", "\r\n"));
    await write("generated/schema.graphql", SCHEMA_V1.replaceAll("\n", "\r\n"));
    const clean = await check({ config, configDir: directory });
    expect(clean.exitCode).toBe(0);
    expect(clean.diagnostics).toEqual([]);

    await write("generated/types.ts", "line one\nline two\nline three\n");
    const edited = await check({ config, configDir: directory });
    expect(edited.exitCode).toBe(3);
    expect(
      edited.diagnostics.find(
        (diagnostic) => diagnostic.code === "TAMPERED_ARTIFACT",
      ),
    ).toMatchObject({ file: "generated/types.ts", severity: "error" });
  });

  it("skips tamper checking when disabled by config or CLI", async () => {
    const artifacts = {
      "generated/schema.graphql": hashBytes(SCHEMA_V1),
      "generated/types.ts": hashBytes("original"),
    };
    await write("generated/types.ts", "tampered");

    const configDisabled = await setup({
      artifacts,
      stalePolicy: "off",
      tamperCheck: false,
    });
    expect(
      (await check({ config: configDisabled, configDir: directory })).exitCode,
    ).toBe(0);

    const cliDisabled = await setup({ artifacts, stalePolicy: "off" });
    expect(
      (
        await check({
          config: cliDisabled,
          configDir: directory,
          tamperCheck: false,
        })
      ).exitCode,
    ).toBe(0);
  });

  it("does not track the cache fallback as an artifact", async () => {
    const config = await setup({
      source: { type: "file", path: "input.graphql" },
      documents: { "src/query.graphql": "query Q {\n  hello\n}\n" },
      sdlPath: "node_modules/.cache/sdl-bridge/core.schema.graphql",
      artifacts: {},
      stalePolicy: "off",
    });
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("stalePolicy off never probes the endpoint", async () => {
    const server = await startHttpServer((_request, response) => {
      response.writeHead(500);
      response.end();
    });
    servers.push(server);
    const config = await setup({
      source: { type: "http", url: server.url },
      stalePolicy: "off",
    });
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(0);
    expect(server.requests).toEqual([]);
  });

  it("warn reports drift and unreachable sources but still exits 0", async () => {
    const driftConfig = await setup({
      probeSdl: SCHEMA_V2,
      stalePolicy: "warn",
    });
    const drift = await check({ config: driftConfig, configDir: directory });
    expect(drift.exitCode).toBe(0);
    expect(
      drift.diagnostics.find(
        (diagnostic) => diagnostic.code === "STALE_SOURCE",
      ),
    ).toMatchObject({ severity: "warning" });

    const offlineConfig = await setup({
      source: { type: "file", path: "missing.graphql" },
      probeSdl: null,
      stalePolicy: "warn",
    });
    const offline = await check({ config: offlineConfig, configDir: directory });
    expect(offline.exitCode).toBe(0);
    expect(
      offline.diagnostics.find(
        (diagnostic) => diagnostic.code === "SOURCE_UNREACHABLE",
      ),
    ).toMatchObject({ severity: "warning" });
  });

  it("if-reachable fails on drift but ignores an unreachable source", async () => {
    const driftConfig = await setup({
      probeSdl: SCHEMA_V2,
      stalePolicy: "if-reachable",
    });
    expect(
      (await check({ config: driftConfig, configDir: directory })).exitCode,
    ).toBe(2);

    const offlineConfig = await setup({
      source: { type: "file", path: "missing.graphql" },
      probeSdl: null,
      stalePolicy: "if-reachable",
    });
    const offline = await check({ config: offlineConfig, configDir: directory });
    expect(offline.exitCode).toBe(0);
    expect(offline.diagnostics).toEqual([]);
  });

  it.each([
    ["strict", "error", 2],
    ["if-reachable", "error", 2],
    ["warn", "warning", 0],
  ] as const)(
    "reports a missing lockfile entry like drift under %s",
    async (stalePolicy, severity, exitCode) => {
      const config = await setup({ lockHash: null, stalePolicy });
      const report = await check({ config, configDir: directory });
      expect(report.diagnostics).toMatchObject([{ code: "STALE_SOURCE", severity }]);
      expect(report.exitCode).toBe(exitCode);
    },
  );

  it("only warns about a missing lockfile entry while the source serves no SDL", async () => {
    // `sync` could not create the entry now, so do not block under if-reachable.
    const server = await startHttpServer((request, response) => {
      const healthy = request.url === "/v1/health";
      response.writeHead(healthy ? 200 : 503, { "Content-Type": "application/json" });
      response.end(healthy ? JSON.stringify({ status: "error", hash: null }) : "");
    });
    servers.push(server);
    const config = await setup({
      source: { type: "http", url: server.url },
      lockHash: null,
      stalePolicy: "if-reachable",
    });
    const report = await check({ config, configDir: directory });
    expect(report.diagnostics.map(({ code }) => code)).toContain("STALE_SOURCE");
    expect(report.exitCode).toBe(0);
  });

  it("strict fails on drift with exit 2 and on unreachable sources with exit 4", async () => {
    const driftConfig = await setup({
      probeSdl: SCHEMA_V2,
      stalePolicy: "strict",
    });
    const drift = await check({ config: driftConfig, configDir: directory });
    expect(drift.exitCode).toBe(2);
    expect(
      drift.diagnostics.find(
        (diagnostic) => diagnostic.code === "STALE_SOURCE",
      ),
    ).toMatchObject({ severity: "error" });

    const offlineConfig = await setup({
      source: { type: "file", path: "missing.graphql" },
      probeSdl: null,
      stalePolicy: "strict",
    });
    const offline = await check({ config: offlineConfig, configDir: directory });
    expect(offline.exitCode).toBe(4);
    expect(
      offline.diagnostics.find(
        (diagnostic) => diagnostic.code === "SOURCE_UNREACHABLE",
      ),
    ).toMatchObject({ severity: "error" });
  });

  it("honors a per-source stalePolicy override", async () => {
    const config = await setup({
      probeSdl: SCHEMA_V2,
      stalePolicy: "off",
    });
    config.sources.core!.stalePolicy = "strict";
    expect(
      (await check({ config, configDir: directory })).exitCode,
    ).toBe(2);
  });

  it("probes a static HTTP SDL URL and exits 2 on drift under strict", async () => {
    const server = await startHttpServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(SCHEMA_V2);
    });
    servers.push(server);
    const config = await setup({
      source: { type: "http", url: `${server.url}/schema.graphql` },
      stalePolicy: "strict",
    });
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(2);
    expect(server.requests).toEqual(["/schema.graphql"]);
  });

  it("reports exit 4 for an unreachable static HTTP URL under strict", async () => {
    const config = await setup({
      source: { type: "http", url: "http://127.0.0.1:1/schema.graphql" },
      stalePolicy: "strict",
    });
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(4);
  });

  it("fails strict checks when /v1/health reports a schema extraction error", async () => {
    const lockHash = hashBytes(SCHEMA_V1);
    const server = await v1Server({
      status: "error",
      healthHash: lockHash,
      sdl: SCHEMA_V1,
      etagHash: lockHash,
    });
    const config = await setup({
      source: { type: "http", url: server.url },
      stalePolicy: "strict",
    });

    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(4);
    expect(
      report.diagnostics.find(
        (diagnostic) => diagnostic.code === "SOURCE_HEALTH_ERROR",
      ),
    ).toMatchObject({ severity: "error" });
    expect(server.requests).toContain("/v1/health");
    expect(server.requests).toContain("/v1/schema.graphql");
  });

  it("warns about /v1/health errors under warn and if-reachable", async () => {
    for (const stalePolicy of ["warn", "if-reachable"] as const) {
      const lockHash = hashBytes(SCHEMA_V1);
      const server = await v1Server({
        status: "error",
        healthHash: lockHash,
        sdl: SCHEMA_V1,
        etagHash: lockHash,
      });
      const config = await setup({
        source: { type: "http", url: server.url },
        stalePolicy,
      });
      const report = await check({ config, configDir: directory });
      expect(report.exitCode, stalePolicy).toBe(0);
      expect(
        report.diagnostics.find(
          (diagnostic) => diagnostic.code === "SOURCE_HEALTH_ERROR",
        ),
        stalePolicy,
      ).toMatchObject({ severity: "warning" });
    }
  });

  it("passes strict checks when the backend recovers without an SDL change", async () => {
    const lockHash = hashBytes(SCHEMA_V1);
    const server = await v1Server({
      status: "ready",
      healthHash: lockHash,
      sdl: SCHEMA_V1,
      etagHash: lockHash,
    });
    const config = await setup({
      source: { type: "http", url: server.url },
      stalePolicy: "strict",
    });
    expect(
      (await check({ config, configDir: directory })).exitCode,
    ).toBe(0);
  });

  it("treats a ready health hash mismatch as stale", async () => {
    const lockHash = hashBytes(SCHEMA_V1);
    const server = await v1Server({
      status: "ready",
      healthHash: hashBytes(SCHEMA_V2),
      sdl: SCHEMA_V1,
      etagHash: lockHash,
    });
    const config = await setup({
      source: { type: "http", url: server.url },
      stalePolicy: "strict",
    });
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(2);
    expect(
      report.diagnostics.find(
        (diagnostic) => diagnostic.code === "STALE_SOURCE",
      ),
    ).toBeDefined();
  });

  it("routes --ci to ciSource for strict drift and unreachable checks", async () => {
    const server = await startHttpServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(SCHEMA_V2);
    });
    servers.push(server);

    const config = await setup({
      source: { type: "http", url: "http://127.0.0.1:1/local.graphql" },
      ciSource: { type: "http", url: `${server.url}/ci.graphql` },
      stalePolicy: "strict",
    });

    expect(
      (
        await check({
          config,
          configDir: directory,
          ci: true,
        })
      ).exitCode,
    ).toBe(2);
    expect(
      (await check({ config, configDir: directory })).exitCode,
    ).toBe(4);

    const unreachableCi = await setup({
      source: { type: "http", url: "http://127.0.0.1:1/local.graphql" },
      ciSource: { type: "http", url: "http://127.0.0.1:1/ci.graphql" },
      stalePolicy: "strict",
    });
    expect(
      (
        await check({
          config: unreachableCi,
          configDir: directory,
          ci: true,
        })
      ).exitCode,
    ).toBe(4);
  });

  it("uses deterministic exit-code precedence regardless of source order", async () => {
    const invalidDoc = "query Q {\n  missingField\n}\n";

    async function multi(
      order: "invalid-first" | "tampered-first",
    ): Promise<SdlBridgeConfig> {
      await write("generated/invalid.graphql", SCHEMA_V1);
      await write("generated/tampered.graphql", SCHEMA_V1);
      await write("src/invalid.graphql", invalidDoc);
      await write("generated/types.ts", "original");
      await writeLockfile({
        invalid: {
          sdlHash: hashBytes(SCHEMA_V1),
          sdlPath: "generated/invalid.graphql",
          artifacts: {},
        },
        tampered: {
          sdlHash: hashBytes(SCHEMA_V1),
          sdlPath: "generated/tampered.graphql",
          artifacts: { "generated/types.ts": hashBytes("expected-other") },
        },
      });
      const invalid: SourceConfig = {
        source: { type: "file", path: "input.graphql" },
        documents: ["src/invalid.graphql"],
        outputs: { sdl: { path: "generated/invalid.graphql" } },
      };
      const tampered: SourceConfig = {
        source: { type: "file", path: "input.graphql" },
        documents: [],
        outputs: { sdl: { path: "generated/tampered.graphql" } },
      };
      return {
        stalePolicy: "off",
        sources:
          order === "invalid-first"
            ? { invalid, tampered }
            : { tampered, invalid },
      };
    }

    const first = await multi("invalid-first");
    const second = await multi("tampered-first");
    const firstReport = await check({ config: first, configDir: directory });
    const secondReport = await check({ config: second, configDir: directory });
    expect(firstReport.exitCode).toBe(3);
    expect(secondReport.exitCode).toBe(3);
    expect(firstReport.exitCode).toBe(secondReport.exitCode);
    expect(
      firstReport.diagnostics.map((diagnostic) => diagnostic.code).sort(),
    ).toEqual(
      secondReport.diagnostics.map((diagnostic) => diagnostic.code).sort(),
    );
  });

  it("prefers missing SDL (5) over tampering (3)", async () => {
    await write("generated/tampered.graphql", SCHEMA_V1);
    await write("generated/types.ts", "tampered");
    await writeLockfile({
      missing: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/missing.graphql",
        artifacts: {},
      },
      tampered: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/tampered.graphql",
        artifacts: { "generated/types.ts": hashBytes("original") },
      },
    });
    const config: SdlBridgeConfig = {
      stalePolicy: "off",
      sources: {
        missing: {
          source: { type: "file", path: "input.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/missing.graphql" } },
        },
        tampered: {
          source: { type: "file", path: "input.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/tampered.graphql" } },
        },
      },
    };
    expect(
      (await check({ config, configDir: directory })).exitCode,
    ).toBe(5);
  });

  it("prefers invalid operations (1) over strict unreachable (4)", async () => {
    await write("generated/valid.graphql", SCHEMA_V1);
    await write("src/invalid.graphql", "query Q {\n  missingField\n}\n");
    await writeLockfile({
      invalid: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/invalid.graphql",
        artifacts: {},
      },
      offline: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/valid.graphql",
        artifacts: {},
      },
    });
    await write("generated/invalid.graphql", SCHEMA_V1);
    const invalid: SourceConfig = {
      source: { type: "file", path: "input.graphql" },
      documents: ["src/invalid.graphql"],
      outputs: { sdl: { path: "generated/invalid.graphql" } },
    };
    const offline: SourceConfig = {
      source: { type: "file", path: "missing.graphql" },
      documents: [],
      outputs: { sdl: { path: "generated/valid.graphql" } },
      stalePolicy: "strict",
    };
    for (const sources of [
      { invalid, offline },
      { offline, invalid },
    ]) {
      const report = await check({
        config: { stalePolicy: "off", sources },
        configDir: directory,
      });
      expect(report.exitCode).toBe(1);
    }
  });

  it("prefers unreachable (4) over stale (2)", async () => {
    await write("generated/a.graphql", SCHEMA_V1);
    await write("generated/b.graphql", SCHEMA_V1);
    await write("drifted.graphql", SCHEMA_V2);
    await writeLockfile({
      offline: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/a.graphql",
        artifacts: {},
      },
      drifted: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/b.graphql",
        artifacts: {},
      },
    });
    const offline: SourceConfig = {
      source: { type: "file", path: "missing.graphql" },
      documents: [],
      outputs: { sdl: { path: "generated/a.graphql" } },
      stalePolicy: "strict",
    };
    const drifted: SourceConfig = {
      source: { type: "file", path: "drifted.graphql" },
      documents: [],
      outputs: { sdl: { path: "generated/b.graphql" } },
      stalePolicy: "strict",
    };
    for (const sources of [
      { offline, drifted },
      { drifted, offline },
    ]) {
      const report = await check({
        config: { stalePolicy: "off", sources },
        configDir: directory,
      });
      expect(report.exitCode).toBe(4);
    }
  });

  it("returns exit 5 for an invalid lockfile", async () => {
    const config = await setup({ stalePolicy: "off" });
    await write(".sdl-bridge.lock.json", "not json\n");
    const report = await check({ config, configDir: directory });
    expect(report.exitCode).toBe(5);
    expect(report.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "LOCKFILE_INVALID",
    );
  });

  it("reports unknown --source names as a configuration error (5)", async () => {
    const config = await setup({ stalePolicy: "off" });
    const report = await check({
      config,
      configDir: directory,
      sourceNames: ["nope"],
    });
    expect(report.exitCode).toBe(5);
  });

  it("does not forward configured headers when a probe is redirected to another origin", async () => {
    const seen: Array<[string | undefined, string | string[] | undefined]> = [];
    const target = await startHttpServer((req, res) => {
      seen.push([req.url, req.headers["x-api-key"]]);
      if (req.url === "/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ready", hash: hashBytes(SCHEMA_V1) }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end(SCHEMA_V1);
    });
    const front = await startHttpServer((req, res) => {
      res.writeHead(302, { Location: `${target.url}${req.url ?? ""}` }).end();
    });
    servers.push(target, front);
    await write("schema.graphql", SCHEMA_V1);

    await check(
      {
        sources: {
          core: {
            source: { type: "http", url: front.url, headers: { "X-API-Key": "secret" } },
            documents: [],
            outputs: { sdl: { path: "schema.graphql" } },
          },
        },
      },
      { configDir: directory },
    );
    expect(seen.sort()).toEqual([
      ["/v1/health", undefined],
      ["/v1/schema.graphql", undefined],
    ]);
  });
});
