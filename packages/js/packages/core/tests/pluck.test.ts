import { promises as fs } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TAG_NAMES,
  pluckDocuments,
  pluckFile,
  type PluckFileResult,
} from "@sdl-bridge/core";
import { createTempDir, removeTempDir } from "../../../test-utils/helpers.js";

async function pluck(
  filePath: string,
  code: string,
  options: {
    tagNames?: string[];
    failOnWarnings?: boolean;
    fragmentAliases?: Record<string, string>;
  } = {},
): Promise<PluckFileResult> {
  return pluckFile(filePath, code, {
    configDir: path.dirname(filePath),
    ...(options.tagNames === undefined ? {} : { tagNames: options.tagNames }),
    ...(options.failOnWarnings === undefined
      ? {}
      : { failOnWarnings: options.failOnWarnings }),
    ...(options.fragmentAliases === undefined
      ? {}
      : { fragmentAliases: options.fragmentAliases }),
  });
}

describe("validator/pluck", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(directory);
  });

  it("defaults to gql and graphql tag names", () => {
    expect([...DEFAULT_TAG_NAMES]).toEqual(["gql", "graphql"]);
  });

  it("extracts raw .graphql text at 1:1", async () => {
    const code = "query Raw {\n  hello\n}\n";
    const result = await pluck(path.join(directory, "query.graphql"), code);
    expect(result.diagnostics).toEqual([]);
    expect(result.templates).toHaveLength(1);
    expect(result.templates[0]).toMatchObject({
      body: code,
      line: 1,
      column: 1,
      dynamic: false,
    });
  });

  it("extracts raw .gql text at 1:1", async () => {
    const code = "fragment RawFields on Query {\n  hello\n}\n";
    const result = await pluck(path.join(directory, "query.gql"), code);
    expect(result.templates[0]).toMatchObject({
      body: code,
      line: 1,
      column: 1,
    });
  });

  it.each([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"])(
    "extracts a tagged template from %s with the backtick position preserved",
    async (extension) => {
      const code = [
        "import { gql } from 'graphql-tag';",
        "",
        "const query = gql`",
        "  query GetUser {",
        "    user { id }",
        "  }",
        "`;",
      ].join("\n");
      const result = await pluck(
        path.join(directory, `query${extension}`),
        code,
      );
      expect(result.diagnostics).toEqual([]);
      expect(result.templates).toHaveLength(1);
      expect(result.templates[0]).toMatchObject({
        line: 3,
        column: 19,
      });
      expect(result.templates[0]?.body).toBe(
        "\n  query GetUser {\n    user { id }\n  }\n",
      );
    },
  );

  it("preserves the column of an inline tagged template", async () => {
    const code = "const q = gql`query Inline { hello }`;\n";
    const result = await pluck(path.join(directory, "inline.ts"), code);
    expect(result.templates[0]).toMatchObject({
      line: 1,
      column: 15,
      body: "query Inline { hello }",
    });
  });

  it("supports configured tag names and graphql imports", async () => {
    const custom = await pluck(
      path.join(directory, "custom.ts"),
      "const q = customGraphql`query Custom { hello }`;\n",
      { tagNames: ["customGraphql"] },
    );
    expect(custom.templates).toHaveLength(1);

    const imported = await pluck(
      path.join(directory, "imported.ts"),
      "import { graphql } from 'gatsby';\nconst q = graphql`query Imported { hello }`;\n",
    );
    expect(imported.templates).toHaveLength(1);
  });

  it("extracts both <script setup> and <script> blocks with exact Vue line numbers", async () => {
    const code = [
      "<template>",
      "  <div>gql`query FakeFromTemplate { nope }`</div>",
      "</template>",
      "",
      '<script setup lang="ts">',
      "import { gql } from 'graphql-tag';",
      "",
      "const setupQuery = gql`",
      "  query VueSetup {",
      "    hello",
      "  }",
      "`;",
      "</script>",
      "",
      '<script lang="ts">',
      "const plainQuery = gql`query VuePlain { hello }`;",
      "</script>",
    ].join("\n");

    const result = await pluck(path.join(directory, "Component.vue"), code);
    expect(result.diagnostics).toEqual([]);
    expect(result.templates).toHaveLength(2);
    expect(result.templates[0]).toMatchObject({ line: 8, column: 24 });
    expect(result.templates[0]?.body).toBe(
      "\n  query VueSetup {\n    hello\n  }\n",
    );
    expect(result.templates[1]).toMatchObject({ line: 16, column: 24 });
    expect(result.templates[1]?.body).toBe("query VuePlain { hello }");
  });

  it("detects dynamic ${...} interpolations and honors # sdl-bridge-ignore", async () => {
    const bare = [
      "const query = gql`",
      "  query Dynamic($id: ID!) {",
      "    user(id: ${id}) { id }",
      "  }",
      "`;",
    ].join("\n");
    const bareResult = await pluck(
      path.join(directory, "dynamic.ts"),
      bare,
    );
    expect(bareResult.templates[0]?.dynamic).toBe(true);
    expect(bareResult.diagnostics).toHaveLength(1);
    expect(bareResult.diagnostics[0]).toMatchObject({
      code: "DYNAMIC_INTERPOLATION",
      severity: "warning",
      line: 3,
      column: 16,
    });

    const failOnWarnings = await pluck(
      path.join(directory, "dynamic.ts"),
      bare,
      { failOnWarnings: true },
    );
    expect(failOnWarnings.diagnostics[0]?.severity).toBe("error");

    const sameLine = bare.replace(
      "user(id: ${id}) { id }",
      "user(id: ${id}) { id } # sdl-bridge-ignore",
    );
    expect(
      (await pluck(path.join(directory, "dynamic.ts"), sameLine)).diagnostics,
    ).toEqual([]);

    const preceding = bare.replace(
      "    user(id: ${id}) { id }",
      "    # sdl-bridge-ignore\n    user(id: ${id}) { id }",
    );
    expect(
      (await pluck(path.join(directory, "dynamic.ts"), preceding)).diagnostics,
    ).toEqual([]);
  });

  it("treats a static fragment literal interpolation as resolvable", async () => {
    const code = [
      "const query = gql`",
      "  query WithFragment {",
      "    ...${gql`fragment InlineFields on User { id }`}",
      "  }",
      "`;",
    ].join("\n");
    const result = await pluck(path.join(directory, "fragment.ts"), code);
    expect(result.diagnostics).toEqual([]);
    expect(result.templates.some((template) => template.dynamic)).toBe(false);
    expect(result.templates[0]?.body).toMatch(/\.\.\.\s+InlineFields/);
  });

  it("resolves object-literal fragment compositions without dynamic diagnostics", async () => {
    const code = [
      "import { gql } from 'graphql-tag';",
      "",
      "const fragments = {",
      "  basic: gql`fragment userBasicFields on User { id name }`,",
      "  secondary: gql`fragment userSecondaryFields on User { name }`,",
      "};",
      "",
      "const query = gql`",
      "  query WithObjectFragment {",
      '    user(id: "1") {',
      "      ...userBasicFields",
      "    }",
      "  }",
      "  ${fragments.basic}",
      "`;",
      "",
    ].join("\n");

    const result = await pluck(path.join(directory, "fragments.ts"), code);
    expect(result.diagnostics).toEqual([]);
    expect(result.templates).toHaveLength(3);
    expect(result.templates.every((template) => !template.dynamic)).toBe(true);
    const query = result.templates.find((template) =>
      template.body.includes("WithObjectFragment"),
    );
    expect(query?.body).not.toContain("${fragments.basic}");
  });

  it("keeps the fragment name when an object property completes a spread", async () => {
    const code = [
      "const fragments = {",
      "  basic: gql`fragment userBasicFields on User { id name }`,",
      "};",
      "",
      "const query = gql`",
      "  query WithObjectSpread {",
      '    user(id: "1") { ...${fragments.basic} }',
      "  }",
      "`;",
      "",
    ].join("\n");

    const result = await pluck(path.join(directory, "spread.ts"), code);
    expect(result.diagnostics).toEqual([]);
    const query = result.templates.find((template) =>
      template.body.includes("WithObjectSpread"),
    );
    expect(query?.dynamic).toBe(false);
    expect(query?.body).toMatch(/\.\.\.\s+userBasicFields/);
    expect(query?.body).not.toContain("${");
  });

  it("places a fragment name when a spread interpolation spans lines", async () => {
    const code = [
      "const fragments = {",
      "  basic: gql`fragment userBasicFields on User { id name }`,",
      "};",
      "",
      "const query = gql`",
      "  query WithMultilineSpread {",
      '    user(id: "1") { ...${',
      "      fragments.basic",
      "    } }",
      "  }",
      "`;",
      "",
    ].join("\n");

    const result = await pluck(path.join(directory, "multiline.ts"), code);
    expect(result.diagnostics).toEqual([]);
    const query = result.templates.find((template) =>
      template.body.includes("WithMultilineSpread"),
    );
    expect(query?.dynamic).toBe(false);
    expect(query?.body).toMatch(/\.\.\.\s+userBasicFields/);
    expect(query?.body).not.toContain("${");
  });

  it("resolves identifier fragment compositions without dynamic diagnostics", async () => {
    const code = [
      "const userFields = gql`fragment UserFields on User { id name }`;",
      "",
      "const query = gql`",
      "  query WithIdentifierSpread {",
      '    user(id: "1") { ...${userFields} }',
      "  }",
      "`;",
      "",
    ].join("\n");

    const result = await pluck(path.join(directory, "identifier.ts"), code);
    expect(result.diagnostics).toEqual([]);
    const query = result.templates.find((template) =>
      template.body.includes("WithIdentifierSpread"),
    );
    expect(query?.dynamic).toBe(false);
    expect(query?.body).toMatch(/\.\.\.\s+UserFields/);
  });

  it("uses validation.fragmentAliases as an explicit fallback", async () => {
    const code = [
      "const query = gql`",
      "  query WithAlias {",
      '    user(id: "1") { ...${fragments.basic} }',
      "  }",
      "`;",
      "",
    ].join("\n");

    const result = await pluck(path.join(directory, "alias.ts"), code, {
      fragmentAliases: { "fragments.basic": "userBasicFields" },
    });
    expect(result.diagnostics).toEqual([]);
    const query = result.templates[0];
    expect(query?.dynamic).toBe(false);
    expect(query?.body).toMatch(/\.\.\.\s+userBasicFields/);
  });

  it("resolves fragments imported from another discovered file", async () => {
    const sourceDir = path.join(directory, "src");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(
      path.join(sourceDir, "fragments.ts"),
      [
        "import { gql } from 'graphql-tag';",
        "",
        "export const userFields = gql`fragment UserFields on User { id }`;",
        "export const fragments = {",
        "  basic: gql`fragment BasicFields on User { name }`,",
        "};",
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(sourceDir, "query.ts"),
      [
        "import { gql } from 'graphql-tag';",
        "import { userFields, fragments } from './fragments';",
        "",
        "const query = gql`",
        "  query CrossFile {",
        '    user(id: "1") { ...${userFields} ...${fragments.basic} }',
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const result = await pluckDocuments(
      "core",
      {
        source: { type: "file", path: "schema.graphql" },
        documents: ["src/**/*.ts"],
        outputs: { custom: { command: "true" } },
      },
      { configDir: directory },
    );

    expect(result.diagnostics).toEqual([]);
    const query = result.templates.find((template) =>
      template.body.includes("CrossFile"),
    );
    expect(query?.dynamic).toBe(false);
    expect(query?.body).toMatch(/\.\.\.\s+UserFields/);
    expect(query?.body).toMatch(/\.\.\.\s+BasicFields/);
    expect(query?.body).not.toContain("${");
  });

  it("resolves fragments imported through a namespace", async () => {
    const sourceDir = path.join(directory, "src");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(
      path.join(sourceDir, "fragments.ts"),
      [
        "import { gql } from 'graphql-tag';",
        "",
        "export const basicFields = gql`fragment BasicFields on User { id }`;",
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(sourceDir, "query.ts"),
      [
        "import { gql } from 'graphql-tag';",
        "import * as fragments from './fragments';",
        "",
        "const query = gql`",
        "  query NamespaceSpread {",
        '    user(id: "1") { ...${fragments.basicFields} }',
        "  }",
        "`;",
        "",
      ].join("\n"),
    );

    const result = await pluckDocuments(
      "core",
      {
        source: { type: "file", path: "schema.graphql" },
        documents: ["src/**/*.ts"],
        outputs: { custom: { command: "true" } },
      },
      { configDir: directory },
    );

    expect(result.diagnostics).toEqual([]);
    const query = result.templates.find((template) =>
      template.body.includes("NamespaceSpread"),
    );
    expect(query?.dynamic).toBe(false);
    expect(query?.body).toMatch(/\.\.\.\s+BasicFields/);
  });

  it("discovers documents and ignores dependencies, dist, and generated outputs", async () => {
    const sourceDir = path.join(directory, "src");
    const generatedDir = path.join(directory, "src", "generated");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(generatedDir, { recursive: true });
    await fs.mkdir(path.join(directory, "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(directory, "dist"), { recursive: true });

    await fs.writeFile(path.join(sourceDir, "a.graphql"), "query A { hello }\n");
    await fs.writeFile(path.join(sourceDir, "b.ts"), "export const x = 1;\n");
    await fs.writeFile(
      path.join(generatedDir, "schema.graphql"),
      "query Generated { hello }\n",
    );
    await fs.writeFile(
      path.join(sourceDir, "types.ts"),
      "export const generated = 1;\n",
    );
    await fs.writeFile(
      path.join(directory, "node_modules", "pkg", "bad.graphql"),
      "query Bad { nope }\n",
    );
    await fs.writeFile(
      path.join(directory, "dist", "bad.graphql"),
      "query Bad { nope }\n",
    );

    const result = await pluckDocuments(
      "core",
      {
        source: { type: "file", path: "schema.graphql" },
        documents: ["src/**/*.{graphql,ts}"],
        outputs: {
          sdl: { path: "src/generated/schema.graphql" },
          codegen: { generates: { "src/types.ts": { plugins: [] } } },
        },
      },
      { configDir: directory },
    );

    expect(result.files.map((file) => path.relative(directory, file))).toEqual([
      path.join("src", "a.graphql"),
      path.join("src", "b.ts"),
    ]);
    expect(result.templates.map((template) => template.displayFile)).toEqual([
      "src/a.graphql",
    ]);
  });
});
