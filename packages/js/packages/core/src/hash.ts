import { createHash } from "node:crypto";

export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export type HashableBytes = Buffer | Uint8Array | ArrayBuffer;

/**
 * Compute the lowercase SHA-256 of the exact bytes supplied.
 *
 * Strings are encoded as UTF-8 (never re-printed through graphql-js), which
 * keeps JS hashes byte-identical to Python's `hashlib.sha256(canonical_bytes)`.
 */
export function hashBytes(bytes: HashableBytes | string): string {
  const hash = createHash("sha256");
  if (typeof bytes === "string") {
    hash.update(Buffer.from(bytes, "utf8"));
  } else if (bytes instanceof ArrayBuffer) {
    hash.update(Buffer.from(bytes));
  } else {
    // Preserve the view's offset/length: a Uint8Array may be a slice of a
    // larger backing buffer and only its visible bytes are hashed.
    hash.update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }
  return hash.digest("hex");
}

/** Alias communicating intent at call sites that hash wire/disk SDL bytes. */
export const hashSdlBytes = hashBytes;

/** Alias for hashing UTF-8 text content. */
export function hashUtf8(text: string): string {
  return hashBytes(Buffer.from(text, "utf8"));
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}
