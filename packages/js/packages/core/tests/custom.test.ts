import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LockfileManager,
  PipelineError,
  SourceRunner,
  hashBytes,
  readLockfile,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

const SCHEMA = "type Query {\n  hello: String!\n}\n";

async function writeHook(
  directory: string,
  name: string,
  body: string,
): Promise<string> {
  const scriptPath = path.join(directory, name);
  await fs.writeFile(scriptPath, body, "utf8");
  return `"${process.execPath}" "${scriptPath}"`;
}

function createRunner(
  directory: string,
  custom: {
    command: string;
    cwd?: string;
    outputs?: string[];
  },
): SourceRunner {
  const lockfile = new LockfileManager({
    lockfilePath: path.join(directory, ".sdl-bridge.lock.json"),
    configDir: directory,
  });
  return new SourceRunner({
    sourceName: "core",
    sourceConfig: {
      source: { type: "file", path: "unused.graphql" },
      documents: [],
      outputs: {
        sdl: { path: "generated/schema.graphql" },
        custom,
      },
    },
    configDir: directory,
    lockfile,
  });
}

function schemaPayload(): { bytes: Uint8Array; hash: string } {
  const bytes = new Uint8Array(Buffer.from(SCHEMA, "utf8"));
  return { bytes, hash: hashBytes(bytes) };
}

describe("custom hook pipeline", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("runs with SDL_BRIDGE_SOURCE/SDL_PATH/HASH and tracks declared outputs", async () => {
    const command = await writeHook(
      directory,
      "hook.cjs",
      `const fs = require("node:fs");
fs.writeFileSync("env.json", JSON.stringify({
  source: process.env.SDL_BRIDGE_SOURCE,
  sdlPath: process.env.SDL_BRIDGE_SDL_PATH,
  hash: process.env.SDL_BRIDGE_HASH,
}));
fs.mkdirSync("generated", { recursive: true });
fs.writeFileSync("generated/custom.txt", "custom artifact\\n");
`,
    );
    const runner = createRunner(directory, {
      command,
      outputs: ["generated/custom.txt"],
    });

    const result = await runner.sync(schemaPayload());
    expect(result.status).toBe("written");

    const env = JSON.parse(
      await fs.readFile(path.join(directory, "env.json"), "utf8"),
    ) as { source: string; sdlPath: string; hash: string };
    expect(env).toEqual({
      source: "core",
      sdlPath: path.join(directory, "generated/schema.graphql"),
      hash: hashBytes(SCHEMA),
    });

    const customPath = path.join(directory, "generated/custom.txt");
    const customHash = hashBytes(await fs.readFile(customPath));
    expect(result.artifacts).toEqual({
      "generated/schema.graphql": hashBytes(SCHEMA),
      "generated/custom.txt": customHash,
    });

    const entry = (
      await readLockfile(path.join(directory, ".sdl-bridge.lock.json"))
    ).sources.core;
    expect(entry?.artifacts).toEqual({
      "generated/schema.graphql": hashBytes(SCHEMA),
      "generated/custom.txt": customHash,
    });
  });

  it("runs the command in the configured cwd", async () => {
    await fs.mkdir(path.join(directory, "hooks"), { recursive: true });
    const command = await writeHook(
      directory,
      "hooks/hook.cjs",
      `const fs = require("node:fs");
fs.writeFileSync("cwd.txt", process.cwd());
`,
    );
    const runner = createRunner(directory, { command, cwd: "hooks" });

    await runner.sync(schemaPayload());
    expect(await fs.readFile(path.join(directory, "hooks/cwd.txt"), "utf8")).toBe(
      path.join(directory, "hooks"),
    );
  });

  it("fails the pipeline on a non-zero exit code", async () => {
    const runner = createRunner(directory, {
      command: `"${process.execPath}" -e "process.exit(7)"`,
    });

    const promise = runner.sync(schemaPayload());
    await expect(promise).rejects.toBeInstanceOf(PipelineError);
    await expect(promise).rejects.toThrow(/custom command failed[\s\S]*code 7/);

    const lockfile = await readLockfile(
      path.join(directory, ".sdl-bridge.lock.json"),
    );
    expect(lockfile.sources.core).toBeUndefined();
  });

  it("fails when a declared output was not produced", async () => {
    const command = await writeHook(
      directory,
      "no-output.cjs",
      "process.exit(0);\n",
    );
    const runner = createRunner(directory, {
      command,
      outputs: ["generated/missing.txt"],
    });

    await expect(runner.sync(schemaPayload())).rejects.toThrow(
      /did not produce declared output generated\/missing\.txt/,
    );
  });

  it("re-runs and repairs a tampered custom output on an unchanged schema", async () => {
    const command = await writeHook(
      directory,
      "hook.cjs",
      `const fs = require("node:fs");
fs.appendFileSync("runs.log", "run\\n");
fs.mkdirSync("generated", { recursive: true });
fs.writeFileSync("generated/custom.txt", "custom artifact\\n");
`,
    );
    const runner = createRunner(directory, {
      command,
      outputs: ["generated/custom.txt"],
    });

    const payload = schemaPayload();
    await runner.sync(payload);
    const customPath = path.join(directory, "generated/custom.txt");
    await fs.writeFile(customPath, "tampered\n");

    const repaired = await runner.sync(payload);
    expect(repaired.status).toBe("written");
    expect(await fs.readFile(customPath, "utf8")).toBe("custom artifact\n");
    const runs = await fs.readFile(path.join(directory, "runs.log"), "utf8");
    expect(runs.trim().split("\n")).toHaveLength(2);
  });
});
