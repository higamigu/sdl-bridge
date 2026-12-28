import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashBytes, type SdlBridgeConfig } from "@sdl-bridge/core";
import { runCli, type CliIO } from "../src/index.js";
import { createTempDir, removeTempDir, waitFor } from "../../../test-utils/helpers.js";

interface Captured {
  io: CliIO;
  stdout(): string;
  stderr(): string;
  lines(): string[];
}

function captureIo(signal?: AbortSignal): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      ...(signal === undefined ? {} : { signal }),
    },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    lines: () => [...out, ...err].join("").split("\n").filter(Boolean),
  };
}

function fileSource(input: string, output: string): SdlBridgeConfig["sources"][string] {
  return {
    source: { type: "file", path: input },
    documents: [],
    outputs: { sdl: { path: output } },
  };
}

const cliPackageJson = JSON.parse(
  await fs.readFile(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

describe("sdl-bridge CLI", () => {
  let directory: string;
  let configPath: string;

  beforeEach(async () => {
    directory = await createTempDir();
    configPath = path.join(directory, "sdl-bridge.config.json");
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  async function writeConfig(config: SdlBridgeConfig): Promise<void> {
    await fs.writeFile(configPath, JSON.stringify(config, null, 2));
  }

  it("syncs all sources and writes lockfile entries", async () => {
    await fs.writeFile(path.join(directory, "a.graphql"), "type Query { a: Boolean }\n");
    await fs.writeFile(path.join(directory, "b.graphql"), "type Query { b: Boolean }\n");
    await writeConfig({
      sources: {
        a: fileSource("a.graphql", "generated/a.graphql"),
        b: fileSource("b.graphql", "generated/b.graphql"),
      },
    });

    const captured = captureIo();
    const code = await runCli(
      ["sync", "--config", configPath, "--log-level", "silent"],
      captured.io,
    );
    expect(code).toBe(0);
    expect(await fs.readFile(path.join(directory, "generated/a.graphql"), "utf8")).toBe(
      "type Query { a: Boolean }\n",
    );
    expect(await fs.readFile(path.join(directory, "generated/b.graphql"), "utf8")).toBe(
      "type Query { b: Boolean }\n",
    );
    const lockfile = JSON.parse(
      await fs.readFile(path.join(directory, ".sdl-bridge.lock.json"), "utf8"),
    ) as { sources: Record<string, { sdlHash: string }> };
    expect(Object.keys(lockfile.sources).sort()).toEqual(["a", "b"]);
    expect(lockfile.sources.a?.sdlHash).toBe(hashBytes("type Query { a: Boolean }\n"));
  });

  it("prints one line per source for each sync result", async () => {
    const sdl = "type Query { a: Boolean }\n";
    await fs.writeFile(path.join(directory, "a.graphql"), sdl);
    await writeConfig({
      sources: {
        a: fileSource("a.graphql", "generated/a.graphql"),
        broken: fileSource("missing.graphql", "generated/broken.graphql"),
      },
    });
    const hash = hashBytes(sdl).slice(0, 12);

    const first = captureIo();
    expect(await runCli(["sync", "--config", configPath], first.io)).toBe(1);
    expect(first.stdout()).toBe(`[a] wrote generated/a.graphql (${hash})\n`);
    expect(first.stderr()).toMatch(/^\[broken\] sync failed: .*missing\.graphql.*\n$/);

    const second = captureIo();
    expect(
      await runCli(["sync", "--config", configPath, "--source", "a"], second.io),
    ).toBe(0);
    expect(second.stdout()).toBe(`[a] up to date (${hash})\n`);
    expect(second.stderr()).toBe("");
  });

  it("filters with repeatable --source flags", async () => {
    await fs.writeFile(path.join(directory, "a.graphql"), "type Query { a: Boolean }\n");
    await fs.writeFile(path.join(directory, "b.graphql"), "type Query { b: Boolean }\n");
    await writeConfig({
      sources: {
        a: fileSource("a.graphql", "generated/a.graphql"),
        b: fileSource("b.graphql", "generated/b.graphql"),
      },
    });

    const captured = captureIo();
    const code = await runCli(
      [
        "sync",
        "--config",
        configPath,
        "--source",
        "b",
        "--log-level",
        "silent",
      ],
      captured.io,
    );
    expect(code).toBe(0);
    await expect(
      fs.access(path.join(directory, "generated/a.graphql")),
    ).rejects.toBeInstanceOf(Error);
    expect(await fs.readFile(path.join(directory, "generated/b.graphql"), "utf8")).toBe(
      "type Query { b: Boolean }\n",
    );
    expect(captured.stdout()).toBe("");
    expect(captured.stderr()).toBe("");
  });

  it("uses ciSource with --ci and reports local failure without it", async () => {
    await fs.writeFile(
      path.join(directory, "publisher.graphql"),
      "type Query { published: Boolean }\n",
    );
    await writeConfig({
      sources: {
        core: {
          source: { type: "file", path: "missing.graphql" },
          ciSource: { type: "file", path: "publisher.graphql" },
          documents: [],
          outputs: { sdl: { path: "generated/schema.graphql" } },
        },
      },
    });

    const local = captureIo();
    expect(
      await runCli(["sync", "--config", configPath, "--log-level", "error"], local.io),
    ).toBe(1);
    expect(local.stderr()).toContain("sync failed");

    const ci = captureIo();
    expect(
      await runCli(
        ["sync", "--config", configPath, "--ci", "--log-level", "silent"],
        ci.io,
      ),
    ).toBe(0);
    expect(
      await fs.readFile(path.join(directory, "generated/schema.graphql"), "utf8"),
    ).toBe("type Query { published: Boolean }\n");
  });

  it("returns exit code 5 for configuration errors", async () => {
    const captured = captureIo();
    const code = await runCli(
      ["sync", "--config", path.join(directory, "nope.json"), "--log-level", "error"],
      captured.io,
    );
    expect(code).toBe(5);
    expect(captured.stderr()).toContain("Config file not found");
  });

  it("supports --help and --version without process exits", async () => {
    const help = captureIo();
    expect(await runCli(["--help"], help.io)).toBe(0);
    expect(help.stdout()).toContain("watch");
    expect(help.stdout()).toContain("sync");

    const version = captureIo();
    expect(await runCli(["--version"], version.io)).toBe(0);
    expect(version.stdout().trim()).toBe(cliPackageJson.version);
  });

  it("watch starts, syncs initially, and stops when aborted", async () => {
    await fs.writeFile(
      path.join(directory, "input.graphql"),
      "type Query { watched: Boolean }\n",
    );
    await writeConfig({
      sources: {
        core: fileSource("input.graphql", "generated/schema.graphql"),
      },
    });
    const controller = new AbortController();
    const captured = captureIo(controller.signal);
    const running = runCli(
      ["watch", "--config", configPath, "--log-level", "silent"],
      captured.io,
    );

    await waitFor(async () => {
      try {
        return (await fs.readFile(
          path.join(directory, "generated/schema.graphql"),
          "utf8",
        )).includes("watched");
      } catch {
        return false;
      }
    });
    controller.abort();
    expect(await running).toBe(0);
  });
});
