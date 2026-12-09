import { describe, expect, it } from "vitest";
import {
  hashArtifactBytes,
  hashArtifactText,
  hashBytes,
  hashSdlBytes,
  hashUtf8,
  isSha256Hex,
  SHA256_HEX_PATTERN,
} from "@sdl-bridge/core";

const HELLO_HASH = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

describe("hashBytes", () => {
  it("matches the known SHA-256 of UTF-8 text", () => {
    expect(hashBytes("hello")).toBe(HELLO_HASH);
    expect(hashUtf8("hello")).toBe(HELLO_HASH);
    expect(hashSdlBytes(Buffer.from("hello", "utf8"))).toBe(HELLO_HASH);
  });

  it("hashes Buffer, Uint8Array, and ArrayBuffer identically", () => {
    const text = "type Query {\n  hello: String!\n}\n";
    const buffer = Buffer.from(text, "utf8");
    const view = new Uint8Array(buffer);
    const arrayBuffer = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    ) as ArrayBuffer;
    expect(hashBytes(buffer)).toBe(hashBytes(view));
    expect(hashBytes(arrayBuffer)).toBe(hashBytes(text));
  });

  it("hashes only the visible bytes of a sliced Uint8Array", () => {
    const backing = Uint8Array.from([
      0x00,
      ...Buffer.from("hello", "utf8"),
      0xff,
    ]);
    expect(hashBytes(backing.subarray(1, 6))).toBe(HELLO_HASH);
  });

  it("does not normalize line endings or trailing whitespace", () => {
    expect(hashBytes("type Query {}\r\n")).not.toBe(hashBytes("type Query {}\n"));
    expect(hashBytes("type Query {}\n\n")).not.toBe(hashBytes("type Query {}\n"));
  });

  it("normalizes CRLF for text artifacts but keeps binary bytes exact", () => {
    expect(hashArtifactBytes("line one\r\nline two\r\n")).toBe(
      hashArtifactBytes("line one\nline two\n"),
    );
    expect(hashArtifactText("line one\r\nline two\r\n")).toBe(
      hashBytes("line one\nline two\n"),
    );

    const binary = Buffer.from([0x00, 0x0d, 0x0a, 0xff]);
    expect(hashArtifactBytes(binary)).toBe(hashBytes(binary));
  });

  it("recognizes lowercase 64-character SHA-256 values only", () => {
    expect(isSha256Hex(HELLO_HASH)).toBe(true);
    expect(isSha256Hex(HELLO_HASH.toUpperCase())).toBe(false);
    expect(isSha256Hex("abc")).toBe(false);
    expect(isSha256Hex(null)).toBe(false);
    expect(SHA256_HEX_PATTERN.test(HELLO_HASH)).toBe(true);
  });
});
