import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeInputsHash, type SourceConfig } from "@sdl-bridge/core";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

const SDL_HASH = "0".repeat(64);

function sourceConfig(documents: string[]): SourceConfig {
  return {
    source: { type: "file", path: "schema.graphql" },
    documents,
    outputs: {
      codegen: {
        generates: { "generated/types.ts": { plugins: ["typescript"] } },
      },
    },
  };
}

describe("computeInputsHash client schema", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("includes inline client schema contents", async () => {
    const base = {
      sourceConfig: sourceConfig([]),
      configDir: directory,
      sdlHash: SDL_HASH,
    };

    const withoutClient = await computeInputsHash(base);
    const first = await computeInputsHash({
      ...base,
      clientSchema: "extend type Query { isFav: Boolean! }",
    });
    const second = await computeInputsHash({
      ...base,
      clientSchema: "extend type Query { isFav: Boolean! note: String }",
    });

    expect(first).not.toBe(withoutClient);
    expect(second).not.toBe(first);
  });

  it("does not count a file-backed client schema as a document", async () => {
    await fs.mkdir(path.join(directory, "src"), { recursive: true });
    await fs.writeFile(
      path.join(directory, "src/client.graphql"),
      "extend type Query { isFav: Boolean! }\n",
    );

    const withDocuments = await computeInputsHash({
      sourceConfig: sourceConfig(["src/**/*.graphql"]),
      configDir: directory,
      sdlHash: SDL_HASH,
      clientSchema: "src/client.graphql",
    });
    const withoutDocuments = await computeInputsHash({
      sourceConfig: sourceConfig([]),
      configDir: directory,
      sdlHash: SDL_HASH,
      clientSchema: "src/client.graphql",
    });

    expect(withDocuments).toBe(withoutDocuments);
  });
});
