import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashBytes, type SdlBridgeConfig } from "@sdl-bridge/core";
import { runCli, type CliIO } from "../src/index.js";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

const SCHEMA_V1 = "type Query {\n  hello: String!\n}\n";
const SCHEMA_V2 = "type Query {\n  hello: String!\n  added: Int\n}\n";

interface Captured {
  io: CliIO;
  stdout(): string;
  stderr(): string;
}

function captureIo(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

describe("sdl-bridge validate/check CLI", () => {
  let directory: string;
  let configPath: string;

  beforeEach(async () => {
    directory = await createTempDir();
    configPath = path.join(directory, "sdl-bridge.config.json");
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  async function write(relativePath: string, content: string): Promise<void> {
    const absolute = path.join(directory, relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
  }

  async function writeConfig(config: SdlBridgeConfig): Promise<void> {
    await write("sdl-bridge.config.json", `${JSON.stringify(config, null, 2)}\n`);
  }

  async function writeLockfile(
    entries: Record<
      string,
      { sdlHash: string; sdlPath: string; artifacts?: Record<string, string> }
    >,
  ): Promise<void> {
    await write(
      ".sdl-bridge.lock.json",
      `${JSON.stringify(
        {
          lockfileVersion: 1,
          sources: Object.fromEntries(
            Object.entries(entries).map(([name, entry]) => [
              name,
              {
                sdlHash: entry.sdlHash,
                sdlPath: entry.sdlPath,
                updatedAt: "2026-01-01T00:00:00.000Z",
                artifacts: entry.artifacts ?? {},
              },
            ]),
          ),
        },
        null,
        2,
      )}\n`,
    );
  }

  async function setupInvalidProject(): Promise<void> {
    await write("generated/schema.graphql", SCHEMA_V1);
    await write(
      "src/query.graphql",
      ["query Q {", "  hello", "  missingField", "}", ""].join("\n"),
    );
    await writeLockfile({
      core: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/schema.graphql",
        artifacts: {},
      },
    });
    await writeConfig({
      stalePolicy: "off",
      sources: {
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: ["src/**/*.graphql"],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });
  }

  it("formats validate diagnostics as text with file:line:col", async () => {
    await setupInvalidProject();
    const captured = captureIo();
    const code = await runCli(
      ["validate", "--config", configPath, "--format", "text"],
      captured.io,
    );
    expect(code).toBe(1);
    expect(captured.stdout()).toContain("[core]");
    expect(captured.stdout()).toContain(
      "src/query.graphql:3:3  error  INVALID_OPERATION",
    );
    expect(captured.stdout()).toContain(
      'Cannot query field "missingField" on type "Query".',
    );
    expect(captured.stdout()).toContain("exit code 1");
  });

  it("formats validate as a single JSON object", async () => {
    await setupInvalidProject();
    const captured = captureIo();
    const code = await runCli(
      ["validate", "--config", configPath, "--format", "json"],
      captured.io,
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(captured.stdout()) as {
      ok: boolean;
      exitCode: number;
      sources: Record<string, { ok: boolean; diagnostics: unknown[] }>;
      diagnostics: Array<{
        code: string;
        file: string;
        line: number;
        column: number;
        severity: string;
      }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(1);
    expect(parsed.sources.core?.ok).toBe(false);
    expect(parsed.diagnostics[0]).toMatchObject({
      code: "INVALID_OPERATION",
      file: "src/query.graphql",
      line: 3,
      column: 3,
      severity: "error",
    });
    expect(captured.stderr()).toBe("");
  });

  it("emits GitHub workflow annotations", async () => {
    await setupInvalidProject();
    const captured = captureIo();
    const code = await runCli(
      ["validate", "--config", configPath, "--format", "github"],
      captured.io,
    );
    expect(code).toBe(1);
    expect(captured.stdout()).toContain(
      '::error file=src/query.graphql,line=3,col=3::Cannot query field "missingField" on type "Query".',
    );
  });

  it("emits GitHub warnings for dynamic interpolations without failing", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await write(
      "src/dynamic.ts",
      [
        "const query = gql`",
        "  query Dynamic($id: ID!) {",
        "    user(id: ${id}) { id }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );
    await writeConfig({
      stalePolicy: "off",
      sources: {
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: ["src/dynamic.ts"],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });
    const captured = captureIo();
    const code = await runCli(
      ["validate", "--config", configPath, "--format", "github"],
      captured.io,
    );
    expect(code).toBe(0);
    expect(captured.stdout()).toContain(
      "::warning file=src/dynamic.ts,line=3,col=16::Dynamic GraphQL interpolation",
    );
  });

  it("prints a success summary for text output", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await write("src/query.graphql", "query Q {\n  hello\n}\n");
    await writeConfig({
      stalePolicy: "off",
      sources: {
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: ["src/query.graphql"],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });
    const captured = captureIo();
    expect(
      await runCli(
        ["validate", "--config", configPath, "--log-level", "silent"],
        captured.io,
      ),
    ).toBe(0);
    expect(captured.stdout()).toContain("all checks passed (1 source)");
  });

  it("returns exit 3 for tampered artifacts and honors --no-tamper-check", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await write("generated/types.ts", "tampered");
    await writeConfig({
      stalePolicy: "off",
      sources: {
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });
    await writeLockfile({
      core: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/schema.graphql",
        artifacts: {
          "generated/schema.graphql": hashBytes(SCHEMA_V1),
          "generated/types.ts": hashBytes("original"),
        },
      },
    });

    const tampered = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--format", "json"],
        tampered.io,
      ),
    ).toBe(3);
    const parsed = JSON.parse(tampered.stdout()) as {
      exitCode: number;
      diagnostics: Array<{ code: string }>;
    };
    expect(parsed.exitCode).toBe(3);
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "TAMPERED_ARTIFACT",
    );

    const skipped = captureIo();
    expect(
      await runCli(
        [
          "check",
          "--config",
          configPath,
          "--no-tamper-check",
          "--format",
          "json",
        ],
        skipped.io,
      ),
    ).toBe(0);
  });

  it("check --artifacts detects stale codegen output and passes after sync", async () => {
    const coreNodeModules = fileURLToPath(
      new URL("../../core/node_modules", import.meta.url),
    );
    await fs.symlink(
      coreNodeModules,
      path.join(directory, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await write("schema.graphql", SCHEMA_V1);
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
    await writeConfig({
      stalePolicy: "off",
      sources: {
        core: {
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
        },
      },
    });

    const synced = captureIo();
    expect(
      await runCli(["sync", "--config", configPath, "--log-level", "silent"], synced.io),
    ).toBe(0);

    const fresh = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--artifacts", "--format", "json"],
        fresh.io,
      ),
    ).toBe(0);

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
    const stale = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--artifacts", "--format", "json"],
        stale.io,
      ),
    ).toBe(3);
    const parsed = JSON.parse(stale.stdout()) as {
      diagnostics: Array<{ code: string; hint?: string }>;
    };
    const diagnostic = parsed.diagnostics.find(
      (entry) => entry.code === "STALE_ARTIFACT",
    );
    expect(diagnostic).toBeDefined();
    expect(diagnostic?.hint).toBe("Run: npx sdl-bridge sync --source core");

    const resynced = captureIo();
    expect(
      await runCli(
        ["sync", "--config", configPath, "--log-level", "silent"],
        resynced.io,
      ),
    ).toBe(0);
    const afterSync = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--artifacts", "--format", "json"],
        afterSync.io,
      ),
    ).toBe(0);
  }, 60_000);

  it("routes check --ci to ciSource under strict", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await write("ci.graphql", SCHEMA_V2);
    await writeLockfile({
      core: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/schema.graphql",
        artifacts: {},
      },
    });
    await writeConfig({
      stalePolicy: "strict",
      sources: {
        core: {
          source: { type: "file", path: "missing.graphql" },
          ciSource: { type: "file", path: "ci.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });

    const ci = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--ci", "--format", "json"],
        ci.io,
      ),
    ).toBe(2);

    const local = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--format", "json"],
        local.io,
      ),
    ).toBe(4);
  });

  it("supports --stale-policy overrides", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await write("input.graphql", SCHEMA_V2);
    await writeLockfile({
      core: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/schema.graphql",
        artifacts: {},
      },
    });
    await writeConfig({
      stalePolicy: "strict",
      sources: {
        core: {
          source: { type: "file", path: "input.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });

    expect(
      await runCli(
        ["check", "--config", configPath, "--stale-policy", "warn"],
        captureIo().io,
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["check", "--config", configPath, "--stale-policy", "off"],
        captureIo().io,
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["check", "--config", configPath, "--stale-policy", "strict"],
        captureIo().io,
      ),
    ).toBe(2);
  });

  it("supports --offline as a stale-policy off shorthand", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await writeLockfile({
      core: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/schema.graphql",
        artifacts: {},
      },
    });
    await writeConfig({
      stalePolicy: "strict",
      sources: {
        core: {
          source: { type: "file", path: "missing.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });

    const offline = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--offline", "--format", "json"],
        offline.io,
      ),
    ).toBe(0);
    const parsed = JSON.parse(offline.stdout()) as { exitCode: number };
    expect(parsed.exitCode).toBe(0);

    const explicitOff = captureIo();
    expect(
      await runCli(
        [
          "check",
          "--config",
          configPath,
          "--offline",
          "--stale-policy",
          "off",
          "--format",
          "json",
        ],
        explicitOff.io,
      ),
    ).toBe(0);

    const conflict = captureIo();
    expect(
      await runCli(
        [
          "check",
          "--config",
          configPath,
          "--offline",
          "--stale-policy",
          "strict",
          "--format",
          "json",
        ],
        conflict.io,
      ),
    ).toBe(5);
    const conflictReport = JSON.parse(conflict.stdout()) as {
      exitCode: number;
      diagnostics: Array<{ code: string; message: string }>;
    };
    expect(conflictReport.exitCode).toBe(5);
    expect(conflictReport.diagnostics[0]?.code).toBe("CONFIG_ERROR");
    expect(conflictReport.diagnostics[0]?.message).toContain(
      "--stale-policy strict",
    );
  });

  it("returns exit 5 with a JSON report when the config is missing", async () => {
    const captured = captureIo();
    const code = await runCli(
      [
        "validate",
        "--config",
        path.join(directory, "missing.json"),
        "--format",
        "json",
      ],
      captured.io,
    );
    expect(code).toBe(5);
    const parsed = JSON.parse(captured.stdout()) as {
      ok: boolean;
      exitCode: number;
      diagnostics: Array<{ code: string }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(5);
    expect(parsed.diagnostics[0]?.code).toBe("CONFIG_ERROR");
  });

  it("keeps JSON output pure when an if-reachable source is offline", async () => {
    await write("generated/schema.graphql", SCHEMA_V1);
    await writeLockfile({
      core: {
        sdlHash: hashBytes(SCHEMA_V1),
        sdlPath: "generated/schema.graphql",
        artifacts: {},
      },
    });
    await writeConfig({
      stalePolicy: "if-reachable",
      sources: {
        core: {
          source: { type: "file", path: "missing.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });
    const captured = captureIo();
    expect(
      await runCli(
        ["check", "--config", configPath, "--format", "json"],
        captured.io,
      ),
    ).toBe(0);
    expect(() => JSON.parse(captured.stdout())).not.toThrow();
  });

  it("exposes validate and check in --help", async () => {
    const captured = captureIo();
    expect(await runCli(["--help"], captured.io)).toBe(0);
    expect(captured.stdout()).toContain("validate");
    expect(captured.stdout()).toContain("check");
  });
});
