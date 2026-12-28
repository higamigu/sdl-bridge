import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  E2EContext,
  REPO_ROOT,
  SseClient,
  assertPythonAvailable,
  copyDirectory,
  createTempDirectory,
  ensureCliBuilt,
  fetchJson,
  fetchText,
  getFreePort,
  linkWorkspaceModules,
  runJsCli,
  runPythonCli,
  sha256Hex,
  sleep,
  spawnJavaScriptCli,
  spawnPythonServe,
  startFixtureServer,
  startStaticSdlServer,
  waitFor,
  waitForHealth,
  writeBackendProject,
  writeFile,
  writeFrontendConfig,
} from "./e2e-helpers.js";

const EXAMPLES = path.join(REPO_ROOT, "examples");
const EXAMPLE_BACKEND = path.join(EXAMPLES, "polyrepo-backend-strawberry");
const EXAMPLE_FRONTEND_TS = path.join(EXAMPLES, "polyrepo-frontend-ts");
const EXAMPLE_FRONTEND_GRAPHQL = path.join(EXAMPLES, "polyrepo-frontend-graphql");

const BASE_SCHEMA = `import strawberry

@strawberry.type
class Product:
    id: strawberry.ID
    name: str
    price_cents: int

@strawberry.type
class Query:
    @strawberry.field
    def greeting(self) -> str:
        return "hello from sdl-bridge"

    @strawberry.field
    def product(self, id: strawberry.ID) -> Product:
        return Product(id=id, name="Example product", price_cents=1999)

schema = strawberry.Schema(query=Query)
`;

interface LockfileEntry {
  sdlHash: string;
  sdlPath: string;
  updatedAt: string;
  artifacts: Record<string, string>;
}

interface Lockfile {
  lockfileVersion: number;
  sources: Record<string, LockfileEntry>;
}

async function readJson<T>(filePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function fileSignature(
  filePath: string,
): Promise<{ mtimeNs: bigint; ino: bigint; size: bigint }> {
  const stats = await fs.stat(filePath, { bigint: true });
  return { mtimeNs: stats.mtimeNs, ino: stats.ino, size: stats.size };
}

function urlFor(port: number): string {
  return `http://127.0.0.1:${port}`;
}

async function startBackend(
  ctx: E2EContext,
  directory: string,
  schemaSource = BASE_SCHEMA,
): Promise<{ port: number; baseUrl: string; server: ReturnType<typeof spawnPythonServe> }> {
  await writeBackendProject(directory, schemaSource);
  const port = await getFreePort();
  const server = ctx.track(spawnPythonServe(directory, port));
  const baseUrl = urlFor(port);
  await waitForHealth(baseUrl, { server });
  return { port, baseUrl, server };
}

describe("cross-language end-to-end acceptance matrix", () => {
  const ctx = new E2EContext();

  beforeAll(async () => {
    await assertPythonAvailable();
    await ensureCliBuilt();
  }, 120_000);

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("acceptance #1: Strawberry schemas and zero-arg factories auto-detect", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    await copyDirectory(EXAMPLE_BACKEND, backend);

    const instance = await runPythonCli(["export"], { cwd: backend });
    expect(instance.code).toBe(0);
    expect(instance.stderr).not.toContain("error:");
    expect(instance.stdout).toContain("greeting: String!");
    expect(instance.stdout).toContain("product(id: ID!): Product!");

    const factory = await runPythonCli(
      ["export", "app.graphql.schema:create_schema"],
      { cwd: backend },
    );
    expect(factory.code).toBe(0);
    expect(factory.stdout).toBe(instance.stdout);

    const port = await getFreePort();
    const server = ctx.track(spawnPythonServe(backend, port));
    const baseUrl = urlFor(port);
    const health = await waitForHealth(baseUrl, { server });
    expect(health.status).toBe("ready");
    expect(health.hash).toBe(sha256Hex(instance.stdout));

    const meta = await fetchJson<{
      adapter: string;
      adapterVersion: string | null;
      status: string;
      hash: string;
      sdlBytes: number;
    }>(`${baseUrl}/v1/meta`);
    expect(meta.adapter).toBe("strawberry");
    expect(meta.adapterVersion).toMatch(/^\d+\.\d+/);
    expect(meta.status).toBe("ready");
    expect(meta.sdlBytes).toBe(Buffer.byteLength(instance.stdout));
  }, 30_000);

  it("acceptance #2: the missing Strawberry extra fails cleanly with its install hint", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const blocker = path.join(root, "block_strawberry");
    await writeFile(
      blocker,
      "sitecustomize.py",
      `import importlib.util

_orig_find_spec = importlib.util.find_spec


def _blocked_find_spec(name, package=None):
    if name == "strawberry" or name.startswith("strawberry."):
        return None
    return _orig_find_spec(name, package)


importlib.util.find_spec = _blocked_find_spec
`,
    );
    await writeFile(
      blocker,
      "dummy_schema.py",
      `schema = object()\n`,
    );

    const result = await runPythonCli(
      ["export", "dummy_schema:schema", "--adapter", "strawberry"],
      {
        cwd: blocker,
        env: { PYTHONPATH: blocker },
      },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('pip install "sdl-bridge[strawberry]"');
  }, 30_000);

  it("acceptance #3: third-party entry-point adapters work explicitly and via auto", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const plugin = path.join(root, "plugin");
    await writeFile(
      plugin,
      "demo_plugin.py",
      `from graphql import build_schema
from sdl_bridge.adapters.base import AdapterResult


class DemoSchema:
    pass


class DemoAdapter:
    name = "demo"
    priority = 200
    install_hint = None

    def is_available(self):
        return True

    def can_handle(self, target_obj):
        return isinstance(target_obj, DemoSchema)

    def to_graphql_schema(self, target_obj):
        return AdapterResult(
            schema=build_schema("type Query { fromDemo: String }"),
            adapter_name=self.name,
            adapter_version="0.0.1",
        )
`,
    );
    await writeFile(
      plugin,
      "demo_plugin-0.0.1.dist-info/entry_points.txt",
      `[sdl_bridge.adapters]
demo = demo_plugin:DemoAdapter
`,
    );
    await writeFile(
      plugin,
      "demo_plugin-0.0.1.dist-info/METADATA",
      `Metadata-Version: 2.1
Name: demo-plugin
Version: 0.0.1
`,
    );
    await writeFile(
      root,
      "demo_app.py",
      `from demo_plugin import DemoSchema

schema = DemoSchema()
`,
    );

    const env = { PYTHONPATH: plugin };
    const inventory = await runPythonCli(["adapters", "--json"], {
      cwd: root,
      env,
    });
    expect(inventory.code).toBe(0);
    const adapters = JSON.parse(inventory.stdout) as Array<{
      name: string;
      priority: number;
      className: string;
    }>;
    expect(adapters.map((adapter) => adapter.name)).toEqual([
      "demo",
      "strawberry",
      "graphql_core",
    ]);
    expect(adapters[0]?.className).toBe("demo_plugin.DemoAdapter");

    for (const adapter of ["demo", "auto"]) {
      const exported = await runPythonCli(
        ["export", "demo_app:schema", "--adapter", adapter],
        { cwd: root, env },
      );
      expect(exported.code).toBe(0);
      expect(exported.stdout).toBe("type Query {\n  fromDemo: String\n}\n");
    }
  }, 30_000);

  it("acceptance #4: serve survives a syntax error, emits schema_error, keeps last-known-good, and recovers", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const { baseUrl, server } = await startBackend(ctx, backend);
    const schemaUrl = `${baseUrl}/v1/schema.graphql`;

    const sse = await SseClient.connect(`${baseUrl}/v1/events`);
    ctx.addCleanup(() => sse.close());
    const connected = await sse.next("connected");
    expect(connected.data.status).toBe("ready");
    const baselineHash = String(connected.data.hash);
    const baselineSdl = await fetchText(schemaUrl);
    expect(sha256Hex(baselineSdl)).toBe(baselineHash);

    await fs.writeFile(
      path.join(backend, "app/schema.py"),
      `${BASE_SCHEMA}\ndef broken(:\n`,
      "utf8",
    );

    const errorEvent = await sse.next("schema_error", 20_000);
    expect(String(errorEvent.data.message)).toMatch(/^SyntaxError:/);
    expect(errorEvent.data.servingLastKnownGood).toBe(true);
    expect(errorEvent.data.hash).toBe(baselineHash);
    expect(server.hasExited).toBe(false);

    const stillServed = await fetch(schemaUrl);
    expect(stillServed.status).toBe(200);
    expect(await stillServed.text()).toBe(baselineSdl);
    expect(stillServed.headers.get("x-sdl-hash")).toBe(baselineHash);

    const failedMeta = await fetchJson<{ status: string; error: { type: string } | null }>(
      `${baseUrl}/v1/meta`,
    );
    expect(failedMeta.status).toBe("error");
    expect(failedMeta.error?.type).toBe("SyntaxError");

    await fs.writeFile(
      path.join(backend, "app/schema.py"),
      BASE_SCHEMA.replace(
        `    @strawberry.field
    def product(self, id: strawberry.ID) -> Product:
        return Product(id=id, name="Example product", price_cents=1999)`,
        `    @strawberry.field
    def product(self, id: strawberry.ID) -> Product:
        return Product(id=id, name="Example product", price_cents=1999)

    @strawberry.field
    def recovered(self) -> str:
        return "yes"`,
      ),
      "utf8",
    );

    const updated = await sse.next("schema_updated", 20_000);
    expect(updated.data.previousHash).toBe(baselineHash);
    expect(updated.data.hash).not.toBe(baselineHash);

    const recoveredHealth = await waitForHealth(baseUrl, { server });
    expect(recoveredHealth.status).toBe("ready");
    expect(recoveredHealth.hash).toBe(String(updated.data.hash));
    const recoveredSdl = await fetchText(schemaUrl);
    expect(recoveredSdl).toContain("recovered: String!");
    expect(sha256Hex(recoveredSdl)).toBe(String(updated.data.hash));
  }, 45_000);

  it("acceptance #5: user print() output never corrupts worker IPC or canonical SDL", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const noisySchema = `print("debug: schema module is importing")
print('{"ok": false, "sdl": "corrupted"}')
${BASE_SCHEMA}`;
    const { baseUrl } = await startBackend(ctx, backend, noisySchema);

    const exported = await runPythonCli(["export"], { cwd: backend });
    expect(exported.code).toBe(0);
    expect(exported.stdout).not.toContain("debug:");
    expect(exported.stdout).not.toContain("corrupted");
    expect(exported.stdout.startsWith("type Product {")).toBe(true);

    const hashed = await runPythonCli(["hash"], { cwd: backend });
    expect(hashed.code).toBe(0);
    expect(hashed.stdout.trim()).toMatch(/^[a-f0-9]{64}$/);
    expect(hashed.stdout.trim()).toBe(sha256Hex(exported.stdout));

    const wireSdl = await fetchText(`${baseUrl}/v1/schema.graphql`);
    expect(wireSdl).toBe(exported.stdout);
    expect(sha256Hex(wireSdl)).toBe(hashed.stdout.trim());
  }, 30_000);

  it("acceptance #6: Python and JS agree byte-for-byte on the canonical SHA-256", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const { baseUrl } = await startBackend(ctx, backend);

    const pythonHash = await runPythonCli(["hash"], { cwd: backend });
    expect(pythonHash.code).toBe(0);
    const expectedHash = pythonHash.stdout.trim();
    expect(expectedHash).toMatch(/^[a-f0-9]{64}$/);

    const wireResponse = await fetch(`${baseUrl}/v1/schema.graphql`);
    const wireBytes = new Uint8Array(await wireResponse.arrayBuffer());
    const wireText = new TextDecoder().decode(wireBytes);
    expect(sha256Hex(wireBytes)).toBe(expectedHash);
    expect(wireText).not.toContain("\r");
    expect(wireText.endsWith("\n")).toBe(true);
    expect(wireText.endsWith("\n\n")).toBe(false);

    const frontend = path.join(root, "frontend");
    await writeFrontendConfig(frontend, [
      {
        name: "core",
        url: baseUrl,
        sdlPath: "src/graphql/core.schema.graphql",
      },
    ]);

    const synced = await runJsCli(["sync"], { cwd: frontend });
    expect(synced.code).toBe(0);
    const lockfile = await readJson<Lockfile>(
      path.join(frontend, ".sdl-bridge.lock.json"),
    );
    expect(lockfile.sources.core?.sdlHash).toBe(expectedHash);

    const snapshot = await fs.readFile(
      path.join(frontend, "src/graphql/core.schema.graphql"),
    );
    expect(sha256Hex(snapshot)).toBe(expectedHash);
    expect(snapshot.equals(Buffer.from(wireBytes))).toBe(true);
  }, 30_000);

  it("acceptance #7: source B syncs while source A is offline and A recovers in the same watch", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backendB = path.join(root, "backend-b");
    const backendA = path.join(root, "backend-a");
    await writeBackendProject(backendB, BASE_SCHEMA, {
      sourceId: "source-b",
    });
    await writeBackendProject(
      backendA,
      BASE_SCHEMA.replace("hello from sdl-bridge", "alpha"),
      { sourceId: "source-a" },
    );

    const portB = await getFreePort();
    const serverB = ctx.track(spawnPythonServe(backendB, portB));
    const baseB = urlFor(portB);
    await waitForHealth(baseB, { server: serverB });

    const portA = await getFreePort();
    const frontend = path.join(root, "frontend");
    await writeFrontendConfig(frontend, [
      {
        name: "alpha",
        url: urlFor(portA),
        sdlPath: "src/graphql/alpha.graphql",
      },
      {
        name: "beta",
        url: baseB,
        sdlPath: "src/graphql/beta.graphql",
      },
    ]);

    const watch = ctx.track(spawnJavaScriptCli(["watch"], { cwd: frontend }));
    const betaPath = path.join(frontend, "src/graphql/beta.graphql");
    await waitFor(() => exists(betaPath), {
      timeoutMs: 20_000,
      message: "source B did not sync while source A was offline",
    });
    expect(watch.hasExited).toBe(false);
    expect(await exists(path.join(frontend, "src/graphql/alpha.graphql"))).toBe(false);

    const serverA = ctx.track(spawnPythonServe(backendA, portA));
    await waitForHealth(urlFor(portA), { server: serverA });

    const alphaPath = path.join(frontend, "src/graphql/alpha.graphql");
    const lockfilePath = path.join(frontend, ".sdl-bridge.lock.json");
    // Sync writes the snapshot before it updates the lockfile, so wait for
    // the lockfile entry too, not only for the snapshot file to appear.
    await waitFor(
      async () => {
        if (!(await exists(alphaPath))) {
          return false;
        }
        try {
          const current = await readJson<Lockfile>(lockfilePath);
          return current.sources.alpha !== undefined;
        } catch {
          return false;
        }
      },
      {
        timeoutMs: 25_000,
        message: "source A did not recover after its backend came online",
      },
    );

    const lockfile = await readJson<Lockfile>(lockfilePath);
    expect(Object.keys(lockfile.sources).sort()).toEqual(["alpha", "beta"]);
    expect(lockfile.sources.alpha?.sdlHash).toBe(
      sha256Hex(await fs.readFile(alphaPath)),
    );
    expect(lockfile.sources.beta?.sdlHash).toBe(
      sha256Hex(await fs.readFile(betaPath)),
    );

    const stopped = await watch.stop();
    expect(stopped.code).toBe(0);
  }, 60_000);

  it("acceptance #8: an unchanged hash performs zero disk writes (HMR loop guard)", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const { baseUrl } = await startBackend(ctx, backend);

    const frontend = path.join(root, "frontend");
    await linkWorkspaceModules(frontend);
    await writeFrontendConfig(frontend, [
      {
        name: "core",
        url: baseUrl,
        documents: ["src/**/*.ts"],
        sdlPath: "src/graphql/core.schema.graphql",
        codegen: {
          "src/graphql/core.generated.ts": {
            plugins: ["typescript", "typescript-operations"],
          },
        },
      },
    ]);
    await writeFile(
      frontend,
      "src/query.ts",
      `import { gql } from "graphql-tag";

export const QUERY = gql\`
  query Hello {
    greeting
  }
\`;
`,
    );

    const first = await runJsCli(["sync"], { cwd: frontend });
    expect(first.code).toBe(0);

    const watched = [
      path.join(frontend, "src/graphql/core.schema.graphql"),
      path.join(frontend, "src/graphql/core.generated.ts"),
      path.join(frontend, ".sdl-bridge.lock.json"),
    ];
    await sleep(50);
    const before = await Promise.all(watched.map((filePath) => fileSignature(filePath)));

    const second = await runJsCli(["sync"], { cwd: frontend });
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("up to date");
    expect(await Promise.all(watched.map((filePath) => fileSignature(filePath)))).toEqual(
      before,
    );

    // A watch connection starting from the same lockfile must also skip writes.
    const watch = ctx.track(spawnJavaScriptCli(["watch"], { cwd: frontend }));
    await sleep(1_200);
    expect(watch.hasExited).toBe(false);
    expect(await Promise.all(watched.map((filePath) => fileSignature(filePath)))).toEqual(
      before,
    );

    // A backend save that does not change the schema must not fan out a write.
    await fs.writeFile(path.join(backend, "app/schema.py"), BASE_SCHEMA, "utf8");
    await sleep(1_500);
    expect(await Promise.all(watched.map((filePath) => fileSignature(filePath)))).toEqual(
      before,
    );
    expect(watch.stdout).not.toContain("wrote ");
    await watch.stop();
  }, 60_000);

  it("acceptance #9: offline pre-commit passes clean operations and reports deleted fields", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const { baseUrl, server } = await startBackend(ctx, backend);

    const frontend = path.join(root, "frontend");
    await writeFrontendConfig(
      frontend,
      [
        {
          name: "core",
          url: baseUrl,
          documents: ["src/**/*.graphql"],
          sdlPath: "src/graphql/core.schema.graphql",
        },
      ],
      { stalePolicy: "if-reachable" },
    );
    await writeFile(
      frontend,
      "src/queries/product.graphql",
      `query GetProduct {
  product {
    id
    name
  }
}
`,
    );
    const firstSync = await runJsCli(["sync"], { cwd: frontend });
    expect(firstSync.code).toBe(0);

    // Remove Product.name from the backend, wait for the live hash to change,
    // and commit the new snapshot before going offline.
    const initialHealth = await fetchJson<{ hash: string }>(`${baseUrl}/v1/health`);
    await fs.writeFile(
      path.join(backend, "app/schema.py"),
      BASE_SCHEMA.replace("    name: str\n", "").replace(
        ', name="Example product"',
        "",
      ),
      "utf8",
    );
    await waitFor(
      async () => {
        const health = await fetchJson<{ hash: string; status: string }>(
          `${baseUrl}/v1/health`,
        );
        return health.status === "ready" && health.hash !== initialHealth.hash;
      },
      { timeoutMs: 15_000, message: "backend did not publish the removed field" },
    );
    const secondSync = await runJsCli(["sync", "--force"], { cwd: frontend });
    expect(secondSync.code).toBe(0);
    await server.stop();

    await writeFile(
      frontend,
      "src/queries/product.graphql",
      `query GetProduct {
  product(id: "1") {
    id
  }
}
`,
    );
    const clean = await runJsCli(["check"], { cwd: frontend });
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain("source offline; skipped staleness check");

    await writeFile(
      frontend,
      "src/queries/product.graphql",
      `query GetProduct {
  product(id: "1") {
    name
  }
}
`,
    );
    const invalid = await runJsCli(["check"], { cwd: frontend });
    expect(invalid.code).toBe(1);
    expect(invalid.stdout).toContain(
      'src/queries/product.graphql:3:5  error  INVALID_OPERATION  Cannot query field "name" on type "Product".',
    );
  }, 60_000);

  it("acceptance #10: hand-editing a snapshot or generated TypeScript exits 3", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const frontend = path.join(root, "frontend");
    await copyDirectory(EXAMPLE_FRONTEND_TS, frontend);
    await linkWorkspaceModules(frontend);

    const baseline = await runJsCli(["check", "--stale-policy", "off"], {
      cwd: frontend,
    });
    expect(baseline.code).toBe(0);

    const snapshotPath = path.join(
      frontend,
      "src/graphql/core.schema.graphql",
    );
    const snapshot = await fs.readFile(snapshotPath, "utf8");
    await fs.writeFile(snapshotPath, `${snapshot}# tampered by hand\n`, "utf8");
    const snapshotTampered = await runJsCli(
      ["check", "--stale-policy", "off"],
      { cwd: frontend },
    );
    expect(snapshotTampered.code).toBe(3);
    expect(snapshotTampered.stdout).toContain("TAMPERED_ARTIFACT");
    expect(snapshotTampered.stdout).toContain(
      "src/graphql/core.schema.graphql",
    );

    await fs.writeFile(snapshotPath, snapshot, "utf8");
    const generatedPath = path.join(
      frontend,
      "src/graphql/core.generated.ts",
    );
    await fs.appendFile(generatedPath, "// tampered by hand\n", "utf8");
    const generatedTampered = await runJsCli(
      ["check", "--stale-policy", "off"],
      { cwd: frontend },
    );
    expect(generatedTampered.code).toBe(3);
    expect(generatedTampered.stdout).toContain("TAMPERED_ARTIFACT");
    expect(generatedTampered.stdout).toContain(
      "src/graphql/core.generated.ts",
    );
  }, 30_000);

  it("acceptance #11: Vue <script setup> and .ts operations report exact line numbers", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    await writeFile(
      root,
      "schema.graphql",
      `type Query {
  thing: Thing
  other: Other
}

type Thing {
  id: ID!
}

type Other {
  id: ID!
}
`,
    );
    await writeFile(
      root,
      "sdl-bridge.config.json",
      `${JSON.stringify(
        {
          sources: {
            core: {
              source: { type: "file", path: "schema.graphql" },
              documents: ["src/**/*.{ts,vue}"],
              outputs: { sdl: { path: "schema.graphql" } },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      root,
      "src/Component.vue",
      `<script setup lang="ts">
import { gql } from "graphql-tag";

const query = gql\`
  query GetThing {
    thing {
      id
      bogusVueField
    }
  }
\`;
</script>

<template><div /></template>
`,
    );
    await writeFile(
      root,
      "src/query.ts",
      `import { gql } from "graphql-tag";

export const query = gql\`
  query GetOther {
    other {
      id
      bogusTsField
    }
  }
\`;
`,
    );

    const validated = await runJsCli(["validate"], { cwd: root });
    expect(validated.code).toBe(1);
    expect(validated.stdout).toContain(
      'src/Component.vue:8:7  error  INVALID_OPERATION  Cannot query field "bogusVueField" on type "Thing".',
    );
    expect(validated.stdout).toContain(
      'src/query.ts:7:7  error  INVALID_OPERATION  Cannot query field "bogusTsField" on type "Other".',
    );
  }, 30_000);

  it("acceptance #12: serve refuses a non-loopback bind without --allow-remote", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    await writeBackendProject(root, BASE_SCHEMA);
    const port = await getFreePort();

    const result = await runPythonCli(
      ["serve", "--host", "0.0.0.0", "--port", String(port)],
      { cwd: root, timeoutMs: 20_000 },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Refusing to bind");
    expect(result.stderr).toContain("--allow-remote");
  }, 30_000);

  it("acceptance #13: --ci --stale-policy strict resolves ciSource and maps drift/unreachable", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const schemaV1 = "type Query {\n  hello: String!\n}\n";
    const schemaV2 = "type Query {\n  hello: String!\n  added: Int\n}\n";
    let ciBody = schemaV1;

    const ciServer = await startStaticSdlServer(() => ciBody);
    ctx.addCleanup(() => ciServer.close());
    const devServer = await startFixtureServer((_request, response) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("the dev URL must not be contacted with --ci");
    });
    ctx.addCleanup(() => devServer.close());

    const frontend = path.join(root, "frontend");
    await writeFrontendConfig(frontend, [
      {
        name: "core",
        url: `${devServer.url}/dev/schema.graphql`,
        ciUrl: `${ciServer.url}/schema.graphql`,
        documents: ["src/**/*.graphql"],
        sdlPath: "src/graphql/core.schema.graphql",
      },
    ]);
    await writeFile(
      frontend,
      "src/queries/hello.graphql",
      "query GetHello {\n  hello\n}\n",
    );

    const synced = await runJsCli(["sync", "--ci"], { cwd: frontend });
    expect(synced.code).toBe(0);
    expect(
      await fs.readFile(
        path.join(frontend, "src/graphql/core.schema.graphql"),
        "utf8",
      ),
    ).toBe(schemaV1);
    expect(devServer.requests).toEqual([]);

    const passing = await runJsCli(
      ["check", "--ci", "--stale-policy", "strict"],
      { cwd: frontend },
    );
    expect(passing.code).toBe(0);
    expect(devServer.requests).toEqual([]);

    ciBody = schemaV2;
    const drifting = await runJsCli(
      ["check", "--ci", "--stale-policy", "strict"],
      { cwd: frontend },
    );
    expect(drifting.code).toBe(2);
    expect(drifting.stdout).toContain("STALE_SOURCE");
    expect(devServer.requests).toEqual([]);

    await ciServer.close();
    const unreachable = await runJsCli(
      ["check", "--ci", "--stale-policy", "strict"],
      { cwd: frontend },
    );
    expect(unreachable.code).toBe(4);
    expect(unreachable.stdout).toContain("SOURCE_UNREACHABLE");
    expect(devServer.requests).toEqual([]);
  }, 45_000);

  it("examples: committed backend/frontend examples run offline cleanly", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const frontendTs = path.join(root, "frontend-ts");
    const frontendGraphql = path.join(root, "frontend-graphql");
    await copyDirectory(EXAMPLE_BACKEND, backend);
    await copyDirectory(EXAMPLE_FRONTEND_TS, frontendTs);
    await copyDirectory(EXAMPLE_FRONTEND_GRAPHQL, frontendGraphql);
    await linkWorkspaceModules(frontendTs);
    await linkWorkspaceModules(frontendGraphql);

    const backendCheck = await runPythonCli(["check"], { cwd: backend });
    expect(backendCheck.code).toBe(0);
    expect(backendCheck.stderr).toContain("sdl-bridge check passed");

    for (const frontend of [frontendTs, frontendGraphql]) {
      const checked = await runJsCli(["check", "--stale-policy", "off"], {
        cwd: frontend,
      });
      expect(checked.code, `${frontend} failed:\n${checked.stdout}${checked.stderr}`).toBe(
        0,
      );
    }

    // The TypeScript example's lefthook glob must not silently skip .mts/.mjs.
    const lefthook = await fs.readFile(
      path.join(frontendTs, "lefthook.yml"),
      "utf8",
    );
    expect(lefthook).toContain("mts,mjs");
  }, 45_000);

  it("examples: both frontend examples sync against the backend example", async () => {
    const root = await createTempDirectory();
    ctx.trackDirectory(root);
    const backend = path.join(root, "backend");
    const frontendTs = path.join(root, "frontend-ts");
    const frontendGraphql = path.join(root, "frontend-graphql");
    await copyDirectory(EXAMPLE_BACKEND, backend);
    await copyDirectory(EXAMPLE_FRONTEND_TS, frontendTs);
    await copyDirectory(EXAMPLE_FRONTEND_GRAPHQL, frontendGraphql);
    await linkWorkspaceModules(frontendTs);
    await linkWorkspaceModules(frontendGraphql);

    const port = await getFreePort();
    const server = ctx.track(spawnPythonServe(backend, port));
    const baseUrl = urlFor(port);
    await waitForHealth(baseUrl, { server });
    const canonicalSdl = await fetchText(`${baseUrl}/v1/schema.graphql`);
    const env = { SDL_BRIDGE_URL: baseUrl };

    for (const frontend of [frontendTs, frontendGraphql]) {
      const synced = await runJsCli(["sync", "--force"], { cwd: frontend, env });
      expect(synced.code, `${frontend} sync failed:\n${synced.stdout}${synced.stderr}`).toBe(
        0,
      );
      const checked = await runJsCli(["check", "--stale-policy", "off"], {
        cwd: frontend,
      });
      expect(checked.code).toBe(0);
      const snapshot = await fs.readFile(
        path.join(frontend, "src/graphql/core.schema.graphql"),
        "utf8",
      );
      expect(snapshot).toBe(canonicalSdl);
    }

    const generated = await fs.readFile(
      path.join(frontendTs, "src/graphql/core.generated.ts"),
      "utf8",
    );
    expect(generated).toContain("ProductQueryQuery");
    expect(generated).toContain("ProductCardFieldsFragment");
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "interrupting a one-shot sync also stops the command it is running",
    async () => {
      const root = await createTempDirectory();
      ctx.trackDirectory(root);
      await writeFile(
        root,
        "sleeper.mjs",
        'import { writeFileSync } from "node:fs";\n' +
          'writeFileSync("pid", String(process.pid));\n' +
          "setTimeout(() => undefined, 20_000);\n",
      );
      await writeFile(
        root,
        "sdl-bridge.config.json",
        JSON.stringify({
          sources: {
            core: {
              source: { type: "command", cmd: "node sleeper.mjs; echo done" },
              documents: [],
              outputs: { sdl: { path: "schema.graphql" } },
            },
          },
        }),
      );
      const cli = ctx.track(spawnJavaScriptCli(["sync"], { cwd: root }));
      const pidFile = path.join(root, "pid");
      await waitFor(async () => (await exists(pidFile)) && (await fs.stat(pidFile)).size > 0);
      const pid = Number(await fs.readFile(pidFile, "utf8"));

      cli.child.kill("SIGINT");

      expect((await cli.exited).signal).toBe("SIGINT");
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
    },
  );
});
