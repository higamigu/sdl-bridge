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
