import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isInlineClientSdl,
  resolveClientSchemaPointer,
} from "@sdl-bridge/core";

describe("client schema resolution", () => {
  it("detects inline SDL and file pointers", () => {
    expect(isInlineClientSdl("extend type Query { isFav: Boolean! }")).toBe(true);
    expect(isInlineClientSdl("type Query {\n  hello: String\n}")).toBe(true);
    expect(isInlineClientSdl("src/graphql/client-schema.graphql")).toBe(false);
  });

  it("treats multi-line SDL ending in a file-looking comment as inline SDL", () => {
    expect(
      isInlineClientSdl("type Local {\n  x: String\n}\n# see client.graphql"),
    ).toBe(true);
  });

  it("detects CR-only newlines before the file-extension check", () => {
    expect(
      isInlineClientSdl("type Local {\r  x: String\r}\r# see client.graphql"),
    ).toBe(true);
  });

  it("treats single-line SDL with a leading description as inline SDL", () => {
    expect(isInlineClientSdl('"desc" type Local { x: String }')).toBe(true);
    expect(isInlineClientSdl('"doc" extend type Query { a: Boolean }')).toBe(true);
  });

  it("treats single-line SDL with a leading block description as inline SDL", () => {
    expect(isInlineClientSdl('"""desc""" type Local { x: String }')).toBe(true);
  });

  it("treats schema{...} without whitespace after schema as inline SDL", () => {
    expect(isInlineClientSdl("schema{ query: Query }")).toBe(true);
  });

  it("passes inline SDL through unchanged", () => {
    const clientSchema = "extend type Query { isFav: Boolean! }";
    expect(
      resolveClientSchemaPointer({ clientSchema }, "/repo/frontend"),
    ).toBe(clientSchema);
  });

  it("resolves a file pointer against the config directory", () => {
    expect(
      resolveClientSchemaPointer(
        { clientSchema: "src/graphql/client-schema.graphql" },
        "/repo/frontend",
      ),
    ).toBe(path.resolve("/repo/frontend/src/graphql/client-schema.graphql"));
  });

  it("returns undefined when no client schema is configured", () => {
    expect(resolveClientSchemaPointer(undefined, "/repo/frontend")).toBeUndefined();
    expect(resolveClientSchemaPointer({}, "/repo/frontend")).toBeUndefined();
  });
});
