import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  atomicWriteFile,
  atomicWriteJson,
  readFileIfExists,
} from "@sdl-bridge/core";
import {
  createTempDir,
  removeTempDir,
} from "../../../test-utils/helpers.js";

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(`simulated ${code}`), { code });
}

describe("atomicWriteFile", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("writes UTF-8 data and replaces existing content", async () => {
    const target = path.join(directory, "schema.graphql");
    await atomicWriteFile(target, "first");
    await atomicWriteFile(target, new Uint8Array(Buffer.from("second", "utf8")));
    expect(await fs.readFile(target, "utf8")).toBe("second");
  });

  it("creates parent directories and leaves no sibling temp files", async () => {
    const target = path.join(directory, "deep", "nested", "schema.graphql");
    await atomicWriteFile(target, "type Query { hello: String }\n");
    expect(await fs.readFile(target, "utf8")).toContain("hello");
    const entries = await fs.readdir(path.dirname(target));
    expect(entries).toEqual(["schema.graphql"]);
  });

  it("retries rename on EPERM and EBUSY without losing the file", async () => {
    const target = path.join(directory, "schema.graphql");
    let attempts = 0;
    await atomicWriteFile(target, "content", {
      maxRetries: 5,
      retryDelayMs: 1,
      sleep: async () => undefined,
      rename: async (from, to) => {
        attempts += 1;
        if (attempts === 1) {
          throw codedError("EPERM");
        }
        if (attempts === 2) {
          throw codedError("EBUSY");
        }
        await fs.rename(from, to);
      },
    });
    expect(attempts).toBe(3);
    expect(await fs.readFile(target, "utf8")).toBe("content");
    expect((await fs.readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("does not retry non-transient rename errors and cleans up the temp file", async () => {
    const target = path.join(directory, "schema.graphql");
    let attempts = 0;
    await expect(
      atomicWriteFile(target, "content", {
        maxRetries: 5,
        retryDelayMs: 1,
        sleep: async () => undefined,
        rename: async () => {
          attempts += 1;
          throw codedError("EACCES");
        },
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(attempts).toBe(1);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it("gives up after the configured retry budget", async () => {
    const target = path.join(directory, "schema.graphql");
    let attempts = 0;
    await expect(
      atomicWriteFile(target, "content", {
        maxRetries: 2,
        retryDelayMs: 1,
        sleep: async () => undefined,
        rename: async () => {
          attempts += 1;
          throw codedError("EBUSY");
        },
      }),
    ).rejects.toMatchObject({ code: "EBUSY" });
    expect(attempts).toBe(3);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it("writes JSON with a trailing newline", async () => {
    const target = path.join(directory, "lock.json");
    await atomicWriteJson(target, { lockfileVersion: 1, sources: {} });
    const raw = await fs.readFile(target, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual({ lockfileVersion: 1, sources: {} });
  });

  it("reads missing files as null and propagates non-ENOENT errors", async () => {
    expect(await readFileIfExists(path.join(directory, "missing"))).toBeNull();
    await expect(readFileIfExists(directory)).rejects.toBeInstanceOf(Error);
  });
});
