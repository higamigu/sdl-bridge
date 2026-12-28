import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileConnector,
  hashBytes,
  readSdlFile,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir, waitFor } from "../../../test-utils/helpers.js";

describe("FileConnector", () => {
  let directory: string;
  let sdlPath: string;

  beforeEach(async () => {
    directory = await createTempDir();
    sdlPath = path.join(directory, "schema.graphql");
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("reads exact bytes without normalizing line endings", async () => {
    const bytes = Buffer.from("type Query {\r\n  hello: String\r\n}\r\n", "utf8");
    await fs.writeFile(sdlPath, bytes);
    const payload = await readSdlFile(sdlPath);
    expect(Buffer.from(payload.bytes)).toEqual(bytes);
    expect(payload.hash).toBe(hashBytes(bytes));
  });

  it("emits the same schema for LF and CRLF checkouts", async () => {
    const sdl = "type Query {\n  hello: String\n}\n";
    await fs.writeFile(sdlPath, sdl.replaceAll("\n", "\r\n"));
    const payload = await new FileConnector({
      path: sdlPath,
      onSchema: () => undefined,
    }).readOnce();
    expect(Buffer.from(payload.bytes).toString("utf8")).toBe(sdl);
    expect(payload.hash).toBe(hashBytes(sdl));
  });

  it("emits the initial schema and watches for debounced changes", async () => {
    await fs.writeFile(sdlPath, "type Query { a: String }\n");
    const updates: string[] = [];
    const connector = new FileConnector({
      path: sdlPath,
      debounceMs: 20,
      onSchema: (payload) => {
        updates.push(Buffer.from(payload.bytes).toString("utf8"));
      },
    });

    await connector.start();
    expect(updates).toEqual(["type Query { a: String }\n"]);

    await fs.writeFile(sdlPath, "type Query { b: String }\n");
    await waitFor(() => updates.length === 2, {
      message: "expected file watcher change event",
    });
    expect(updates[1]).toBe("type Query { b: String }\n");
    await connector.stop();
  });

  it("stops emitting changes after close", async () => {
    await fs.writeFile(sdlPath, "type Query { a: String }\n");
    const updates: string[] = [];
    const connector = new FileConnector({
      path: sdlPath,
      debounceMs: 20,
      onSchema: (payload) => {
        updates.push(payload.hash);
      },
    });
    await connector.start();
    await connector.stop();
    await fs.writeFile(sdlPath, "type Query { b: String }\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(updates).toHaveLength(1);
  });
});
