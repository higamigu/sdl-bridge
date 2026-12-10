import { promises as fs } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DocumentWatcher } from "@sdl-bridge/core";
import {
  createTempDir,
  removeTempDir,
  sleep,
  waitFor,
} from "../../../test-utils/helpers.js";

describe("DocumentWatcher literal files", () => {
  it("watches a literal file inside a glob-magic directory without widening above configDir", async () => {
    const root = await createTempDir();
    const configDir = path.join(root, "work (2026)");
    const schemaDir = path.join(configDir, "schema");
    await fs.mkdir(schemaDir, { recursive: true });

    const clientSchemaPath = path.join(schemaDir, "client.graphql");
    await fs.writeFile(clientSchemaPath, "directive @oneOf on INPUT_OBJECT\n");
    const insideSibling = path.join(configDir, "other.graphql");
    await fs.writeFile(insideSibling, "type Inside { a: Boolean }\n");
    const outsideSibling = path.join(root, "outside.graphql");
    await fs.writeFile(outsideSibling, "type Outside { b: Boolean }\n");

    let changes = 0;
    const watcher = new DocumentWatcher({
      configDir,
      patterns: [],
      files: ["schema/client.graphql"],
      debounceMs: 10,
      onChange: () => {
        changes += 1;
      },
    });

    try {
      await watcher.start();

      await fs.writeFile(clientSchemaPath, "directive @twoOf on INPUT_OBJECT\n");
      await waitFor(() => changes === 1, {
        timeoutMs: 3_000,
        message: "literal client schema edit did not trigger onChange",
      });

      await fs.writeFile(insideSibling, "type Inside { changed: Boolean }\n");
      await fs.writeFile(outsideSibling, "type Outside { changed: Boolean }\n");
      await sleep(150);
      expect(changes).toBe(1);
    } finally {
      await watcher.stop();
      await removeTempDir(root);
    }
  });

  it("fires for both pattern matches and literal files in the same watcher", async () => {
    const configDir = await createTempDir();
    const documentPath = path.join(configDir, "src/query.ts");
    await fs.mkdir(path.dirname(documentPath), { recursive: true });
    await fs.writeFile(documentPath, "query First { a }\n");

    const schemaDir = path.join(configDir, "schema");
    await fs.mkdir(schemaDir, { recursive: true });
    const clientSchemaPath = path.join(schemaDir, "client.graphql");
    await fs.writeFile(clientSchemaPath, "directive @oneOf on INPUT_OBJECT\n");

    let changes = 0;
    const watcher = new DocumentWatcher({
      configDir,
      patterns: ["src/**/*.ts"],
      files: ["schema/client.graphql"],
      debounceMs: 10,
      onChange: () => {
        changes += 1;
      },
    });

    try {
      await watcher.start();

      await fs.writeFile(documentPath, "query Second { a }\n");
      await waitFor(() => changes === 1, {
        timeoutMs: 3_000,
        message: "pattern document edit did not trigger onChange",
      });

      await fs.writeFile(clientSchemaPath, "directive @twoOf on INPUT_OBJECT\n");
      await waitFor(() => changes === 2, {
        timeoutMs: 3_000,
        message: "literal client schema edit did not trigger onChange",
      });
    } finally {
      await watcher.stop();
      await removeTempDir(configDir);
    }
  });
});
