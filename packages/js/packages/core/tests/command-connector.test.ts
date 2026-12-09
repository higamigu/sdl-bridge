import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CommandConnector,
  ConnectorError,
  hashBytes,
  runCommand,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir, waitFor } from "../../../test-utils/helpers.js";

describe("CommandConnector", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("captures stdout bytes exactly and hashes them", async () => {
    const script = path.join(directory, "emit.mjs");
    await fs.writeFile(script, 'process.stdout.write("type Query {\\r\\n  a: String\\r\\n}\\r\\n");\n');
    const result = await runCommand({ cmd: "node emit.mjs", cwd: directory });
    const expected = Buffer.from("type Query {\r\n  a: String\r\n}\r\n", "utf8");
    expect(result.stdout).toEqual(expected);
    expect(Buffer.from(result.bytes)).toEqual(expected);
    expect(result.hash).toBe(hashBytes(expected));
    expect(result.exitCode).toBe(0);
  });

  it("rejects non-zero exits with stderr context", async () => {
    const script = path.join(directory, "fail.mjs");
    await fs.writeFile(script, 'console.error("boom"); process.exit(3);\n');
    await expect(runCommand({ cmd: "node fail.mjs", cwd: directory })).rejects.toThrow(
      /exited with code 3[\s\S]*boom/,
    );
  });

  it("times out long-running commands", async () => {
    const script = path.join(directory, "slow.mjs");
    await fs.writeFile(script, "setTimeout(() => undefined, 5000);\n");
    await expect(
      runCommand({ cmd: "node slow.mjs", cwd: directory, timeoutMs: 100 }),
    ).rejects.toBeInstanceOf(ConnectorError);
  });

  it("runs initially and re-runs when watchPaths change", async () => {
    const inputPath = path.join(directory, "input.txt");
    const script = path.join(directory, "read.mjs");
    await fs.writeFile(
      script,
      'import { readFileSync } from "node:fs"; process.stdout.write(readFileSync("input.txt", "utf8"));\n',
    );
    await fs.writeFile(inputPath, "type Query { a: String }\n");

    const updates: string[] = [];
    const connector = new CommandConnector({
      cmd: "node read.mjs",
      cwd: directory,
      watchPaths: ["input.txt"],
      debounceMs: 20,
      onSchema: (payload) => {
        updates.push(Buffer.from(payload.bytes).toString("utf8"));
      },
    });

    await connector.start();
    expect(updates).toEqual(["type Query { a: String }\n"]);

    await fs.writeFile(inputPath, "type Query { b: String }\n");
    await waitFor(() => updates.length === 2, {
      message: "expected command re-run after watchPaths change",
    });
    expect(updates[1]).toBe("type Query { b: String }\n");
    await connector.stop();
  });
});
