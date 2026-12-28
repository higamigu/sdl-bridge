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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

  it("emits the same schema for LF and CRLF output", async () => {
    await fs.writeFile(path.join(directory, "up.graphql"), "type Query {\r\n  a: String\r\n}\r\n");
    const sdl = "type Query {\n  a: String\n}\n";
    const updates: string[] = [];
    const connector = new CommandConnector({
      cmd: "cat up.graphql",
      cwd: directory,
      onSchema: (payload) => {
        updates.push(Buffer.from(payload.bytes).toString("utf8"), payload.hash);
      },
    });
    await connector.start();
    await connector.stop();
    expect(updates).toEqual([sdl, hashBytes(sdl)]);
    expect((await connector.runOnce()).hash).toBe(hashBytes(sdl));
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

  /** A shell command whose child process outlives a kill of the shell alone. */
  async function writeSleeper(): Promise<{ cmd: string; childPid: () => Promise<number> }> {
    await fs.writeFile(
      path.join(directory, "sleeper.mjs"),
      'import { writeFileSync } from "node:fs";\n' +
        'writeFileSync("pid", String(process.pid));\n' +
        "setTimeout(() => undefined, 15_000);\n",
    );
    const readPid = async (): Promise<number> =>
      Number(await fs.readFile(path.join(directory, "pid"), "utf8").catch(() => "0"));
    return {
      cmd: "node sleeper.mjs; echo done",
      childPid: async () => {
        await waitFor(async () => (await readPid()) > 0);
        return readPid();
      },
    };
  }

  it.skipIf(process.platform === "win32")(
    "kills the whole process tree on timeout",
    async () => {
      const { cmd, childPid } = await writeSleeper();
      await expect(runCommand({ cmd, cwd: directory, timeoutMs: 1_000 })).rejects.toThrow(
        /timed out after 1000ms/,
      );
      const pid = await childPid();
      await waitFor(() => !isAlive(pid), { message: "child survived the timeout" });
    },
    8_000,
  );

  it.skipIf(process.platform === "win32")(
    "kills the whole process tree on abort",
    async () => {
      const { cmd, childPid } = await writeSleeper();
      const controller = new AbortController();
      const run = runCommand({ cmd, cwd: directory, signal: controller.signal });
      const rejected = expect(run).rejects.toBeInstanceOf(ConnectorError);
      const pid = await childPid();
      controller.abort();
      await rejected;
      await waitFor(() => !isAlive(pid), { message: "child survived the abort" });
    },
    8_000,
  );

  it("does not start a command whose signal is already aborted", async () => {
    await expect(
      runCommand({ cmd: "echo ran > ran.txt", cwd: directory, signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(ConnectorError);
    await expect(fs.access(path.join(directory, "ran.txt"))).rejects.toThrow();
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
