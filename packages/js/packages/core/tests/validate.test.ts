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

  it("resolves object-literal fragments and validates their operations (SB-01)", async () => {
    await writeSchema();
    await write(
      "src/fragments.ts",
      [
        "import { gql } from 'graphql-tag';",
        "",
        "export const fragments = {",
        "  basic: gql`",
        "    fragment userBasicFields on User {",
        "      id",
        "      name",
        "    }",
        "  `,",
        "};",
        "",
      ].join("\n"),
    );
    await write(
      "src/users.ts",
      [
        "import { gql } from 'graphql-tag';",
        "import { fragments } from './fragments';",
        "",
        "const query = gql`",
        "  query WithObjectFragment {",
        '    user(id: "1") {',
        "      ...userBasicFields",
        "      missingField",
        "    }",
        "  }",
        "  ${fragments.basic}",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.ts"])),
      { configDir: directory },
    );

    expect(report.sources.core?.documentCount).toBe(2);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === "DYNAMIC_INTERPOLATION",
      ),
    ).toBe(false);
    expect(report.exitCode).toBe(1);
    const invalid = report.diagnostics.find(
      (diagnostic) => diagnostic.code === "INVALID_OPERATION",
    );
    expect(invalid).toMatchObject({
      file: "src/users.ts",
      line: 8,
      column: 7,
      severity: "error",
    });
    expect(invalid?.message).toContain(
      'Cannot query field "missingField" on type "User".',
    );
  });

  it("resolves imported identifier fragments and reports no unused fragments (SB-01)", async () => {
    await writeSchema();
    await write(
      "src/fragments.ts",
      [
        "import { gql } from 'graphql-tag';",
        "",
        "export const userFields = gql`",
        "  fragment UserFields on User {",
        "    id",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );
    await write(
      "src/users.ts",
      [
        "import { gql } from 'graphql-tag';",
        "import { userFields } from './fragments';",
        "",
        "const query = gql`",
        "  query UserQuery {",
        '    user(id: "1") {',
        "      ...UserFields",
        "    }",
        "  }",
        "  ${userFields}",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.ts"])),
      { configDir: directory },
    );
    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("uses validation.fragmentAliases as an explicit fallback (SB-01)", async () => {
    await writeSchema();
    await write(
      "src/fragments.graphql",
      "fragment UserFields on User {\n  id\n}\n",
    );
    await write(
      "src/users.ts",
      [
        "const query = gql`",
        "  query WithAlias {",
        '    user(id: "1") { ...${fragments.basic} }',
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/**/*.{ts,graphql}"])),
      validation: {
        fragmentAliases: { "fragments.basic": "UserFields" },
      },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("does not report unused fragments referenced by a dynamic template (SB-02)", async () => {
    await writeSchema();
    await write(
      "src/location.ts",
      [
        "import { gql } from 'graphql-tag';",
        "",
        "export const locationBasicFields = gql`",
        "  fragment locationBasicFields on Query {",
        "    ping",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );
    await write(
      "src/users.ts",
      [
        "import { gql } from 'graphql-tag';",
        "import { locationBasicFields } from './location';",
        "",
        "const query = gql`",
        "  query Dynamic($id: ID!) {",
        "    user(id: ${id}) {",
        "      ...locationBasicFields",
        "    }",
        "  }",
        "  ${locationBasicFields}",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.ts"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(0);
    expect(report.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "DYNAMIC_INTERPOLATION",
    ]);
    expect(
      report.diagnostics.some((diagnostic) =>
        diagnostic.message.includes("is never used"),
      ),
    ).toBe(false);
  });

  it("detects duplicate operation names when one template is dynamic (SB-03)", async () => {
    await writeSchema();
    await write(
      "src/a.ts",
      "const A = gql`\n  query Same {\n    hello\n  }\n`;\n",
    );
    await write(
      "src/b.ts",
      [
        "const B = gql`",
        "  query Same {",
        "    hello",
        "  }",
        "  ${someDynamicFragment}",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.ts"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    const duplicate = report.diagnostics.find(
      (diagnostic) => diagnostic.code === "DUPLICATE_OPERATION",
    );
    expect(duplicate).toMatchObject({ file: "src/b.ts", severity: "error" });
    expect(duplicate?.message).toContain('Duplicate operation name "Same"');
    expect(duplicate?.message).toContain("src/a.ts");
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === "DYNAMIC_INTERPOLATION",
      ),
    ).toBe(true);
  });

  it("detects duplicate fragment names when one template is dynamic (SB-03)", async () => {
    await writeSchema();
    await write(
      "src/a.graphql",
      "fragment Shared on Query {\n  hello\n}\n",
    );
    await write(
      "src/b.ts",
      [
        "const B = gql`",
        "  fragment Shared on Query {",
        "    hello",
        "  }",
        "  ${someDynamicFragment}",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.{ts,graphql}"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    const duplicate = report.diagnostics.find(
      (diagnostic) => diagnostic.code === "DUPLICATE_FRAGMENT",
    );
    expect(duplicate).toMatchObject({ file: "src/b.ts", severity: "error" });
    expect(duplicate?.message).toContain('Duplicate fragment name "Shared"');
    expect(duplicate?.message).toContain("src/a.graphql");
  });

  it("allows one anonymous operation per template (SB-04)", async () => {
    await writeSchema();
    await write(
      "src/a.ts",
      "const A = gql`\n  query {\n    hello\n  }\n`;\n",
    );
    await write(
      "src/b.ts",
      "const B = gql`\n  query {\n    hello\n  }\n`;\n",
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.ts"])),
      { configDir: directory },
    );
    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("rejects two anonymous operations in one template (SB-04)", async () => {
    await writeSchema();
    await write(
      "src/anonymous.ts",
      [
        "const Q = gql`",
        "  query {",
        "    hello",
        "  }",
        "  query {",
        "    ping",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/anonymous.ts"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    expect(
      report.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "INVALID_OPERATION" &&
          diagnostic.message.includes(
            "This anonymous operation must be the only defined operation.",
          ),
      ),
    ).toBe(true);
  });

  it("rejects anonymous operations when requireNamedOperations is enabled (SB-04)", async () => {
    await writeSchema();
    await write(
      "src/a.ts",
      "const A = gql`\n  query {\n    hello\n  }\n`;\n",
    );
    await write(
      "src/b.ts",
      "const B = gql`\n  query {\n    hello\n  }\n`;\n",
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/**/*.ts"])),
      validation: { requireNamedOperations: true },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(1);
    const invalid = report.diagnostics.find(
      (diagnostic) => diagnostic.code === "INVALID_OPERATION",
    );
    expect(invalid?.message).toContain("requireNamedOperations");
    expect(invalid?.message.toLowerCase()).toContain("anonymous");
    expect(
      report.diagnostics.filter(
        (diagnostic) => diagnostic.code === "INVALID_OPERATION",
      ),
    ).toHaveLength(2);
  });

  it("warns about client-only fields instead of failing validation (SB-06)", async () => {
    await writeSchema();
    await write(
      "src/client.ts",
      [
        "const MOCK = gql`",
        "  query MockProducts {",
        "    mockProducts @client { id name }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/client.ts"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(0);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === "INVALID_OPERATION",
      ),
    ).toBe(false);
    const client = report.diagnostics.find(
      (diagnostic) => diagnostic.code === "CLIENT_DIRECTIVE_FIELD",
    );
    expect(client).toMatchObject({
      severity: "warning",
      file: "src/client.ts",
      line: 3,
      column: 5,
    });
    expect(client?.message).toContain("mockProducts");
    expect(client?.message).toContain("@client");
  });

  it("validates client-only fields declared by clientSchema (SB-06)", async () => {
    await writeSchema();
    await write(
      "schema/client.graphql",
      [
        "type MockProduct {",
        "  id: ID!",
        "  name: String",
        "}",
        "",
        "extend type Query {",
        "  mockProducts: [MockProduct!]!",
        "}",
        "",
      ].join("\n"),
    );
    await write(
      "src/client.ts",
      [
        "const MOCK = gql`",
        "  query MockProducts {",
        "    mockProducts @client { id name }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/client.ts"])),
      validation: { clientSchema: "schema/client.graphql" },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("accepts inline clientSchema SDL and still validates client fields (SB-06)", async () => {
    await writeSchema();
    await write(
      "src/client.ts",
      [
        "const MOCK = gql`",
        "  query MockProducts {",
        "    mockProducts @client { id missing }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/client.ts"])),
      validation: {
        clientSchema: [
          "type MockProduct {",
          "  id: ID!",
          "  name: String",
          "}",
          "extend type Query {",
          "  mockProducts: [MockProduct!]!",
          "}",
        ].join("\n"),
      },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(1);
    expect(
      report.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "INVALID_OPERATION" &&
          diagnostic.message.includes(
            'Cannot query field "missing" on type "MockProduct"',
          ),
      ),
    ).toBe(true);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === "CLIENT_DIRECTIVE_FIELD",
      ),
    ).toBe(false);
  });

  it("rejects two keys in a @oneOf input (F1)", async () => {
    await write(
      "generated/schema.graphql",
      [
        "directive @oneOf on INPUT_OBJECT",
        "input ProductBy @oneOf { id: ID slug: String }",
        "type Query { product(by: ProductBy!): String }",
        "",
      ].join("\n"),
    );
    await write(
      "src/one-of.graphql",
      'query { product(by: { id: "1", slug: "x" }) }\n',
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    const diagnostic = report.diagnostics.find(
      (item) =>
        item.code === "INVALID_OPERATION" &&
        item.message.includes("must specify exactly one key"),
    );
    expect(diagnostic).toMatchObject({
      source: "core",
      file: "src/one-of.graphql",
      severity: "error",
    });
  });

  it("accepts clientSchema definitions for existing server types (SB-06)", async () => {
    await writeSchema();
    await write(
      "src/client.ts",
      [
        "const MOCK = gql`",
        "  query MockProducts {",
        "    mockProducts @client { id name }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/client.ts"])),
      validation: {
        clientSchema: [
          "type MockProduct {",
          "  id: ID!",
          "  name: String",
          "}",
          "type Query {",
          "  mockProducts: [MockProduct!]!",
          "}",
        ].join("\n"),
      },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("strips client directives from server-known fields without warnings (SB-06)", async () => {
    await writeSchema();
    await write(
      "src/client.ts",
      [
        "const Q = gql`",
        "  query KnownClientFields {",
        "    hello @client",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/client.ts"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("honors custom clientDirectives (SB-06)", async () => {
    await writeSchema();
    await write(
      "src/client.ts",
      [
        "const MOCK = gql`",
        "  query MockProducts {",
        "    mockProducts @clientOnly { id }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/client.ts"])),
      validation: { clientDirectives: ["clientOnly"] },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(0);
    const client = report.diagnostics.find(
      (diagnostic) => diagnostic.code === "CLIENT_DIRECTIVE_FIELD",
    );
    expect(client).toMatchObject({ severity: "warning", file: "src/client.ts" });
    expect(client?.message).toContain("@clientOnly");
  });

  describe("client directives on fragments", () => {
    const CLIENT_SCHEMA = [
      "type LocalItem { id: ID! }",
      "extend type Query { localOnly: String localItem: LocalItem }",
    ].join("\n");

    async function validateDocument(
      lines: string[],
      validation: SdlBridgeConfig["validation"] = {},
    ) {
      await writeSchema();
      await write("src/client.graphql", lines.join("\n"));
      return validate(
        { ...configFor(sourceConfig(["src/**/*.graphql"])), validation },
        { configDir: directory },
      );
    }

    it("skips undefined fields of an inline fragment with a warning", async () => {
      const report = await validateDocument([
        "query Q($a: String) {",
        "  hello",
        "  ... on Query @client {",
        "    localOnly(a: $a) { anything }",
        "  }",
        "}",
      ]);

      expect(report.exitCode).toBe(0);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "CLIENT_DIRECTIVE_FIELD",
          severity: "warning",
          file: "src/client.graphql",
          line: 4,
          column: 5,
        }),
      ]);
      expect(report.diagnostics[0]?.message).toContain('"localOnly"');
      expect(report.diagnostics[0]?.message).toContain("@client");
    });

    it("applies to nested inline fragments and fragments without a type", async () => {
      const report = await validateDocument([
        "query Q { hello ... @client { ... on Query { localOnly } } }",
      ]);

      expect(report.exitCode).toBe(0);
      expect(report.diagnostics.map((item) => item.code)).toEqual([
        "CLIENT_DIRECTIVE_FIELD",
      ]);
    });

    it("skips an inline fragment on an undefined type", async () => {
      const report = await validateDocument([
        "query Q { hello ... on LocalThing @client { id } }",
      ]);

      expect(report.exitCode).toBe(0);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({ code: "CLIENT_DIRECTIVE_FIELD", column: 17 }),
      ]);
      expect(report.diagnostics[0]?.message).toContain('"LocalThing"');
    });

    it("skips undefined fields of a fragment spread in another file", async () => {
      await write(
        "src/local.graphql",
        "fragment Local on Query { localOnly ...Nested }\nfragment Nested on LocalThing { id }\n",
      );
      const report = await validateDocument([
        "query Q { hello ...Local @client }",
      ]);

      expect(report.exitCode).toBe(0);
      expect(
        report.diagnostics.map(({ code, file, line }) => ({ code, file, line })),
      ).toEqual([
        { code: "CLIENT_DIRECTIVE_FIELD", file: "src/local.graphql", line: 1 },
        { code: "CLIENT_DIRECTIVE_FIELD", file: "src/local.graphql", line: 2 },
      ]);
    });

    it("skips a fragment that is only spread under an undefined client field", async () => {
      const report = await validateDocument([
        "query Q { hello localItem @client { ...Item } }",
        "fragment Item on LocalItem { id }",
      ]);

      expect(report.exitCode).toBe(0);
      expect(report.diagnostics.map((item) => item.line)).toEqual([1, 2]);
    });

    it("still validates a fragment that is also spread without the directive", async () => {
      const report = await validateDocument([
        "query Local { hello ...Bits @client }",
        "query Server { hello ...Bits }",
        "fragment Bits on Query { localOnly }",
      ]);

      expect(report.exitCode).toBe(1);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "INVALID_OPERATION",
          message: 'Cannot query field "localOnly" on type "Query".',
          line: 3,
        }),
      ]);
    });

    it("validates against clientSchema when it declares the fields", async () => {
      const valid = await validateDocument(
        [
          "query Q { hello ... on Query @client { localOnly } ...Item @client }",
          "fragment Item on Query { localItem { id } }",
        ],
        { clientSchema: CLIENT_SCHEMA },
      );
      expect(valid.diagnostics).toEqual([]);

      const invalid = await validateDocument(
        ["query Q { hello ... on Query @client { localItem { missing } } }"],
        { clientSchema: CLIENT_SCHEMA },
      );
      expect(invalid.exitCode).toBe(1);
      expect(invalid.diagnostics.map((item) => item.message)).toEqual([
        'Cannot query field "missing" on type "LocalItem".',
      ]);
    });

    it("still reports an unknown fragment", async () => {
      const report = await validateDocument(["query Q { hello ...Nope @client }"]);

      expect(report.exitCode).toBe(1);
      expect(report.diagnostics.map((item) => item.message)).toEqual([
        'Unknown fragment "Nope".',
      ]);
    });
  });

  it("reports fragments that no operation reaches", async () => {
    await writeSchema();
    await write(
      "src/fragments.graphql",
      [
        "query Q { user(id: 1) { ...Used } }",
        "fragment Used on User { ...Deep }",
        "fragment Deep on User { id }",
        "fragment Unused on User { ...OnlyInUnused }",
        "fragment OnlyInUnused on User { id }",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );

    expect(report.diagnostics.map((item) => item.message)).toEqual([
      'Fragment "Unused" is never used.',
      'Fragment "OnlyInUnused" is never used.',
    ]);
  });

  it("counts every fragment reached from a dynamic template as used", async () => {
    await writeSchema();
    await write(
      "src/dynamic.ts",
      [
        "const query = gql`",
        "  query Q { user(id: ${id}) { ...Used } }",
        "`;",
        "const used = gql`fragment Used on User { ...Deep }`;",
        "const deep = gql`fragment Deep on User { id }`;",
        "",
      ].join("\n"),
    );

    const report = await validate(
      configFor(sourceConfig(["src/dynamic.ts"])),
      { configDir: directory },
    );

    expect(report.diagnostics.map((item) => item.code)).toEqual([
      "DYNAMIC_INTERPOLATION",
    ]);
  });

  it("defaults noUnusedFragments to a warning (SB-07)", async () => {
    await writeSchema();
    await write(
      "src/fragments.graphql",
      "fragment Unused on User {\n  id\n}\n",
    );

    const report = await validate(
      configFor(sourceConfig(["src/**/*.graphql"])),
      { configDir: directory },
    );

    expect(report.exitCode).toBe(0);
    const unused = report.diagnostics.find((diagnostic) =>
      diagnostic.message.includes('Fragment "Unused" is never used'),
    );
    expect(unused).toMatchObject({
      code: "INVALID_OPERATION",
      severity: "warning",
      file: "src/fragments.graphql",
      line: 1,
      column: 10,
    });
  });

  it("upgrades rule warnings when failOnWarnings is enabled (SB-07)", async () => {
    await writeSchema();
    await write(
      "src/fragments.graphql",
      "fragment Unused on User {\n  id\n}\n",
    );

    const report = await validate(
      {
        ...configFor(sourceConfig(["src/**/*.graphql"])),
        validation: {
          failOnWarnings: true,
          rules: { noUnusedFragments: "warn" },
        },
      },
      { configDir: directory },
    );

    expect(report.exitCode).toBe(1);
    expect(
      report.diagnostics.find((diagnostic) =>
        diagnostic.message.includes('Fragment "Unused" is never used'),
      ),
    ).toMatchObject({ severity: "error" });
  });

  it("rejects anonymous operations in dynamic templates (SB-04)", async () => {
    await writeSchema();
    await write(
      "src/dynamic.ts",
      [
        "const query = gql`",
        "  query($id: ID!) {",
        "    user(id: ${id}) { id }",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const config: SdlBridgeConfig = {
      ...configFor(sourceConfig(["src/dynamic.ts"])),
      validation: { requireNamedOperations: true },
    };
    const report = await validate(config, { configDir: directory });

    expect(report.exitCode).toBe(1);
    expect(
      report.diagnostics.filter(
        (diagnostic) =>
          diagnostic.code === "INVALID_OPERATION" &&
          diagnostic.message.includes("requireNamedOperations"),
      ),
    ).toHaveLength(1);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === "DYNAMIC_INTERPOLATION",
      ),
    ).toBe(true);
  });

  it("supports all noUnusedFragments policies (SB-07)", async () => {
    await writeSchema();
    await write(
      "src/fragments.graphql",
      "fragment Unused on User {\n  id\n}\n",
    );

    const off = await validate(
      {
        ...configFor(sourceConfig(["src/**/*.graphql"])),
        validation: { rules: { noUnusedFragments: "off" } },
      },
      { configDir: directory },
    );
    expect(off.exitCode).toBe(0);
    expect(off.diagnostics).toEqual([]);

    const error = await validate(
      {
        ...configFor(sourceConfig(["src/**/*.graphql"])),
        validation: { rules: { noUnusedFragments: "error" } },
      },
      { configDir: directory },
    );
    expect(error.exitCode).toBe(1);
    expect(
      error.diagnostics.find((diagnostic) =>
        diagnostic.message.includes('Fragment "Unused" is never used'),
      ),
    ).toMatchObject({ severity: "error" });
  });

  it("supports loneAnonymousOperation policies (SB-07)", async () => {
    await writeSchema();
    await write(
      "src/anonymous.ts",
      [
        "const Q = gql`",
        "  query {",
        "    hello",
        "  }",
        "  query {",
        "    ping",
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const warn = await validate(
      {
        ...configFor(sourceConfig(["src/anonymous.ts"])),
        validation: { rules: { loneAnonymousOperation: "warn" } },
      },
      { configDir: directory },
    );
    expect(warn.exitCode).toBe(0);
    const warning = warn.diagnostics.find((diagnostic) =>
      diagnostic.message.includes(
        "This anonymous operation must be the only defined operation.",
      ),
    );
    expect(warning).toMatchObject({ severity: "warning" });

    const off = await validate(
      {
        ...configFor(sourceConfig(["src/anonymous.ts"])),
        validation: { rules: { loneAnonymousOperation: "off" } },
      },
      { configDir: directory },
    );
    expect(off.exitCode).toBe(0);
    expect(off.diagnostics).toEqual([]);
  });

  it("supports uniqueOperationNames policies (SB-07)", async () => {
    await writeSchema();
    await write("src/a.graphql", "query Same {\n  hello\n}\n");
    await write("src/b.graphql", "query Same {\n  hello\n}\n");

    const warn = await validate(
      {
        ...configFor(sourceConfig(["src/**/*.graphql"])),
        validation: { rules: { uniqueOperationNames: "warn" } },
      },
      { configDir: directory },
    );
    expect(warn.exitCode).toBe(0);
    expect(
      warn.diagnostics.find(
        (diagnostic) => diagnostic.code === "DUPLICATE_OPERATION",
      ),
    ).toMatchObject({ severity: "warning" });

    const off = await validate(
      {
        ...configFor(sourceConfig(["src/**/*.graphql"])),
        validation: { rules: { uniqueOperationNames: "off" } },
      },
      { configDir: directory },
    );
    expect(off.exitCode).toBe(0);
    expect(
      off.diagnostics.some(
        (diagnostic) => diagnostic.code === "DUPLICATE_OPERATION",
      ),
    ).toBe(false);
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
