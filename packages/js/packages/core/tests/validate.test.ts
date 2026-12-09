import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  validate,
  type SdlBridgeConfig,
  type SourceConfig,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

const SCHEMA = [
  "type Query {",
  "  hello: String!",
  "  user(id: ID!): User",
  "  ping: String",
  "}",
  "",
  "type User {",
  "  id: ID!",
  "  name: String",
  "}",
  "",
];

function sourceConfig(
  documents: string[],
  overrides: Partial<SourceConfig> = {},
): SourceConfig {
  return {
    source: { type: "file", path: "input.graphql" },
    documents,
    outputs: { sdl: { path: "generated/schema.graphql" } },
    ...overrides,
  };
}

function configFor(source: SourceConfig): SdlBridgeConfig {
  return {
    stalePolicy: "off",
    sources: { core: source },
  };
}

describe("validator/validate", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  async function write(relativePath: string, content: string): Promise<void> {
    const absolute = path.join(directory, relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
  }

  async function writeSchema(relativePath = "generated/schema.graphql"): Promise<void> {
    await write(relativePath, SCHEMA.join("\n"));
  }

  it("reports an invalid .graphql field with exact file:line:column", async () => {
    await writeSchema();
    await write(
      "src/query.graphql",
      ["query Q {", "  hello", "  missingField", "}", ""].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.sources.core?.documentCount).toBe(1);
    const diagnostic = report.diagnostics.find(
      (item) => item.code === "INVALID_OPERATION",
    );
    expect(diagnostic).toMatchObject({
      source: "core",
      file: "src/query.graphql",
      line: 3,
      column: 3,
      severity: "error",
    });
    expect(diagnostic?.message).toContain(
      'Cannot query field "missingField" on type "Query".',
    );
  });

  it("reports an invalid .gql field with exact coordinates", async () => {
    await writeSchema();
    await write(
      "src/query.gql",
      ["query Q {", "  hello", "  missingField", "}", ""].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.gql"])),
      { configDir: directory },
    );
    expect(
      report.diagnostics.find((item) => item.code === "INVALID_OPERATION"),
    ).toMatchObject({ file: "src/query.gql", line: 3, column: 3 });
  });

  it("preserves exact coordinates in .ts/.tsx/.js/.jsx/.mts/.mjs files", async () => {
    await writeSchema();
    const code = [
      "import { gql } from 'graphql-tag';",
      "",
      "export const Q = gql`",
      "  query Q {",
      "    missingField",
      "  }",
      "`;",
      "",
    ].join("\n");

    for (const extension of [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]) {
      const file = `src/query${extension}`;
      await write(file, code);
      const report = await validate(
        configFor(sourceConfig([`src/query${extension}`])),
        { configDir: directory },
      );
      const diagnostic = report.diagnostics.find(
        (item) => item.code === "INVALID_OPERATION",
      );
      expect(diagnostic, extension).toMatchObject({
        file: `src/query${extension}`,
        line: 5,
        column: 5,
      });
    }
  });

  it("reports Vue <script setup> and <script> coordinates", async () => {
    await writeSchema();

    const setup = [
      "<template>",
      "  <div />",
      "</template>",
      '<script setup lang="ts">',
      "import { gql } from 'graphql-tag';",
      "",
      "const Q = gql`",
      "  query VueSetup {",
      "    missingField",
      "  }",
      "`;",
      "</script>",
      "",
    ].join("\n");
    await write("src/Setup.vue", setup);

    const setupReport = await validate(
      configFor(sourceConfig(["src/Setup.vue"])),
      { configDir: directory },
    );
    expect(
      setupReport.diagnostics.find((item) => item.code === "INVALID_OPERATION"),
    ).toMatchObject({ file: "src/Setup.vue", line: 9, column: 5 });

    const plain = [
      "<template><div /></template>",
      "<script>",
      "const Q = gql`query VuePlain { missingField }`;",
      "</script>",
      "",
    ].join("\n");
    await write("src/Plain.vue", plain);
    const plainReport = await validate(
      configFor(sourceConfig(["src/Plain.vue"])),
      { configDir: directory },
    );
    expect(
      plainReport.diagnostics.find((item) => item.code === "INVALID_OPERATION"),
    ).toMatchObject({ file: "src/Plain.vue", line: 3, column: 32 });
  });

  it("maps GraphQL syntax errors back to host coordinates", async () => {
    await writeSchema();
    await write(
      "src/broken.ts",
      [
        "import { gql } from 'graphql-tag';",
        "",
        "const q = gql`",
        "  query Broken {",
        "    hello(",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/broken.ts"])),
      { configDir: directory },
    );
    expect(report.exitCode).toBe(1);
    expect(
      report.diagnostics.find((item) => item.code === "SYNTAX_ERROR"),
    ).toMatchObject({
      file: "src/broken.ts",
      line: 6,
      column: 3,
      severity: "error",
    });
  });

  it("validates operations with cross-file fragments without false unused errors", async () => {
    await writeSchema();
    await write(
      "src/query.graphql",
      [
        "query UserQuery {",
        '  user(id: "1") {',
        "    ...FullUser",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    await write(
      "src/fragments.graphql",
      [
        "fragment FullUser on User {",
        "  ...UserFields",
        "  name",
        "}",
        "",
        "fragment UserFields on User {",
        "  id",
        "}",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );
    expect(report.diagnostics).toEqual([]);
    expect(report.exitCode).toBe(0);
    expect(report.sources.core?.documentCount).toBe(2);
  });

  it("detects duplicate operation and fragment names per source", async () => {
    await writeSchema();
    await write(
      "src/a.graphql",
      "query Same {\n  hello\n}\n\nfragment Shared on Query {\n  hello\n}\n",
    );
    await write(
      "src/b.graphql",
      "query Same {\n  hello\n}\n\nfragment Shared on Query {\n  hello\n}\n",
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    const duplicateOperation = report.diagnostics.find(
      (item) => item.code === "DUPLICATE_OPERATION",
    );
    expect(duplicateOperation).toMatchObject({
      file: "src/b.graphql",
      line: 1,
      column: 7,
    });
    const duplicateFragment = report.diagnostics.find(
      (item) => item.code === "DUPLICATE_FRAGMENT",
    );
    expect(duplicateFragment).toMatchObject({
      file: "src/b.graphql",
      line: 5,
      column: 10,
    });
  });

  it("allows the same names in different sources", async () => {
    await writeSchema();
    await write("src/a.graphql", "query Same {\n  hello\n}\n");
    const config: SdlBridgeConfig = {
      stalePolicy: "off",
      sources: {
        a: sourceConfig(["src/a.graphql"]),
        b: {
          ...sourceConfig(["src/a.graphql"]),
          outputs: { sdl: { path: "generated/b.graphql" } },
        },
      },
    };
    await write("generated/b.graphql", SCHEMA.join("\n"));

    const report = await validate(config, { configDir: directory });
    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("exits 5 when local SDL is missing", async () => {
    await write("src/query.graphql", "query Q {\n  hello\n}\n");
    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );
    expect(report.exitCode).toBe(5);
    expect(report.diagnostics[0]).toMatchObject({
      code: "SDL_MISSING",
      severity: "error",
    });
  });

  it("exits 5 when local SDL is malformed", async () => {
    await write("generated/schema.graphql", "type Query {\n");
    await write("src/query.graphql", "query Q {\n  hello\n}\n");
    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );
    expect(report.exitCode).toBe(5);
    expect(report.diagnostics[0]).toMatchObject({
      code: "SDL_INVALID",
      severity: "error",
      file: "generated/schema.graphql",
    });
  });

  it("uses the cache fallback when outputs.sdl is omitted", async () => {
    const config = configFor({
      source: { type: "file", path: "input.graphql" },
      documents: ["src/**/*.graphql"],
      outputs: { custom: { command: "true" } },
    });
    await write("src/query.graphql", "query Q {\n  hello\n}\n");

    const missing = await validate(config, { configDir: directory });
    expect(missing.exitCode).toBe(5);
    expect(missing.diagnostics[0]?.code).toBe("SDL_MISSING");

    await write(
      "node_modules/.cache/sdl-bridge/core.schema.graphql",
      SCHEMA.join("\n"),
    );
    const present = await validate(config, { configDir: directory });
    expect(present.exitCode).toBe(0);
    expect(present.diagnostics).toEqual([]);
  });

  it("warns on dynamic interpolations unless failOnWarnings is enabled", async () => {
    await writeSchema();
    const code = [
      "const query = gql`",
      '  query Dynamic($id: ID!) {',
      "    user(id: ${id}) { id }",
      "  }",
      "`;",
      "",
    ].join("\n");
    await write("src/dynamic.ts", code);

    const warning = await validate(
      configFor(sourceConfig(["src/dynamic.ts"])),
      { configDir: directory },
    );
    expect(warning.exitCode).toBe(0);
    expect(warning.diagnostics).toHaveLength(1);
    expect(warning.diagnostics[0]).toMatchObject({
      code: "DYNAMIC_INTERPOLATION",
      severity: "warning",
      file: "src/dynamic.ts",
      line: 3,
    });

    const failing: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/dynamic.ts"])),
      validation: { failOnWarnings: true },
    };
    const failure = await validate(failing, { configDir: directory });
    expect(failure.exitCode).toBe(1);
    expect(failure.diagnostics[0]).toMatchObject({
      code: "DYNAMIC_INTERPOLATION",
      severity: "error",
    });
  });

  it("suppresses annotated dynamic interpolations", async () => {
    await writeSchema();
    await write(
      "src/dynamic.ts",
      [
        "const query = gql`",
        '  query Dynamic($id: ID!) {',
        "    # sdl-bridge-ignore",
        "    user(id: ${id}) { id }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );
    const report = await validate(
      configFor(sourceConfig(["src/dynamic.ts"])),
      { configDir: directory },
    );
    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("returns a CONFIG_ERROR report for invalid config", async () => {
    const report = await validate(
      { sources: {} } as unknown as SdlBridgeConfig,
      { configDir: directory },
    );
    expect(report.exitCode).toBe(5);
    expect(report.diagnostics[0]?.code).toBe("CONFIG_ERROR");
  });
});
