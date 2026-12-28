import { parse } from "@vue/compiler-sfc";
import { describe, expect, it } from "vitest";
import { pluckFile } from "@sdl-bridge/core";

function script(name: string, attributes = "setup"): string {
  return `<script ${attributes}>\nconst q = gql\`query ${name} { hello }\`;\n</script>\n`;
}

const TYPED = 'setup lang="ts"';

/** Each component is one that the Vue compiler accepts. */
const COMPONENTS: Record<string, string> = {
  "a generic attribute containing >": script(
    "A",
    `${TYPED} generic="T extends Record<string, any>"`,
  ),
  "a single-quoted attribute containing > and double quotes": script(
    "A",
    `${TYPED} generic='T extends Pick<Item, "id">'`,
  ),
  "attributes on several lines": script(
    "A",
    '\n  setup\n  lang="ts"\n  generic="\n    T extends Map<string, number>,\n    U = T\n  "\n',
  ),
  "an attribute value that looks like a lang attribute": script(
    "A",
    `data-lang="jsx" title='lang="js"' ${TYPED}`,
  ),
  "a script commented out above the real one":
    `<!-- ${script("Old")} -->\n${script("A")}`,
  "a script commented out in the template":
    `<template>\n  <!-- ${script("Old")} -->\n  <p />\n</template>\n${script("A")}`,
  "an escaped closing tag in a string":
    "<script setup>\nconst close = \"<\\/script>\";\nconst q = gql`query A { hello }`;\n</script>\n",
  "a longer closing tag name in a string":
    "<script>\nconst close = \"</scripts>\";\nconst q = gql`query A { hello }`;\n</script >\n",
  "an HTML comment opener in a script":
    `<script>\n// <!--\nconst q = gql\`query A { hello }\`;\n</script>\n${script("B")}`,
  "a script tag in a template attribute":
    `<template>\n  <p title="<script>">a</p>\n</template>\n${script("A")}`,
  "a script tag in a template interpolation":
    `<template>\n  <p v-if="a > b">{{ "<script>" }}</p>\n</template>\n${script("A")}`,
  "a closing template tag in an interpolation":
    `<template>\n  <p>{{ "</template><!--" }}</p>\n</template>\n${script("A")}`,
  "nested templates":
    `<template>\n  <X><template #a="{ b }">{{ b }}</template><template #c /></X>\n</template>\n${script("A")}`,
  "a pug template with an HTML comment opener":
    `<template lang="pug">\np <!-- a\n</template>\n${script("A")}`,
  "a script tag in a style block":
    `<style>\n/* <script> */\n</style>\n${script("A")}`,
  "a script in a custom block":
    `<docs>\n${script("Example")}</docs>\n${script("A")}`,
  "characters whose lowercase form is longer":
    `<template>\n  <p>İİİİİİİİ</p>\n</template>\n${script("A")}`,
  "CRLF line endings": `<!-- old -->\n${script("A")}`.replaceAll("\n", "\r\n"),
};

async function pluckVue(code: string) {
  return pluckFile("/project/Component.vue", code, { configDir: "/project" });
}

describe("Vue single-file component scripts", () => {
  for (const [title, code] of Object.entries(COMPONENTS)) {
    it(`finds the same scripts as the Vue compiler with ${title}`, async () => {
      const { descriptor, errors } = parse(code, { sourceMap: false });
      expect(errors).toEqual([]);
      const expected = [descriptor.script, descriptor.scriptSetup]
        .flatMap((block) => (block === null ? [] : [block]))
        .sort((a, b) => a.loc.start.offset - b.loc.start.offset)
        .flatMap((block) =>
          [...block.content.matchAll(/query \w+ \{ hello \}/g)].map((match) => match[0]),
        );
      expect(expected).not.toEqual([]);

      const { templates, diagnostics } = await pluckVue(code);

      expect(diagnostics).toEqual([]);
      expect(templates.map((template) => template.body)).toEqual(expected);
      const lines = code.split(/\r?\n/);
      for (const { body, line, column } of templates) {
        expect(lines[line - 1]?.slice(column - 1, column - 1 + body.length)).toBe(body);
      }
    });
  }

  it("parses an unquoted lang attribute", async () => {
    const { templates, diagnostics } = await pluckVue(
      "<script setup lang=ts>\nconst a = 1 as number;\nconst q = gql`query A { hello }`;\n</script>\n",
    );
    expect(diagnostics).toEqual([]);
    expect(templates).toHaveLength(1);
  });

  it("still finds a script after a template that is never closed", async () => {
    const { templates } = await pluckVue(`<template>\n  <p />\n${script("A")}`);
    expect(templates.map((template) => template.body)).toEqual(["query A { hello }"]);
  });

  it("ends a script at a literal closing tag, as the Vue compiler does", async () => {
    const code =
      "<script setup>\nconst q = gql`query A { hello }`;\n// </script>\nconst r = gql`query B { hello }`;\n</script>\n";
    expect(parse(code, { sourceMap: false }).errors).toHaveLength(1);

    const { templates } = await pluckVue(code);
    expect(templates.map((template) => template.body)).toEqual(["query A { hello }"]);
  });
});
