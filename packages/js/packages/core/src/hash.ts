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

function toBuffer(bytes: HashableBytes | string): Buffer {
  if (typeof bytes === "string") {
    return Buffer.from(bytes, "utf8");
  }
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(bytes);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** True when a buffer looks like UTF-8 text (no NUL bytes in its content). */
function looksLikeText(buffer: Buffer): boolean {
  return !buffer.includes(0);
}

/**
 * Hash a working-tree text artifact with CRLF normalized to LF.
 *
 * Git checkouts with `core.autocrlf=true` rewrite committed LF text to CRLF.
 * Normalizing before hashing keeps those clean checkouts byte-equivalent to
 * Linux while still detecting any real content edit. Binary artifacts (which
 * contain NUL bytes) are hashed byte-for-byte.
 */
export function hashArtifactBytes(bytes: HashableBytes | string): string {
  const buffer = toBuffer(bytes);
  if (!looksLikeText(buffer)) {
    return hashBytes(buffer);
  }
  return hashBytes(buffer.toString("utf8").replaceAll("\r\n", "\n"));
}

/**
 * SDL from a local file or command, with CRLF converted to LF. Its hash must not
 * depend on how git or the operating system writes line endings. SDL received
 * over HTTP is never converted: its hash has to match the one of the server.
 */
export function normalizeLocalSdl(bytes: HashableBytes): {
  bytes: Uint8Array;
  hash: string;
} {
  // latin1 maps every byte to one character, so no other byte changes.
  const text = toBuffer(bytes).toString("latin1").replaceAll("\r\n", "\n");
  const normalized = new Uint8Array(Buffer.from(text, "latin1"));
  return { bytes: normalized, hash: hashBytes(normalized) };
}

/**
 * Match an on-disk SDL snapshot against the hash of the bytes it was written
 * from. Returns those original bytes, undoing a git CRLF checkout if needed, or
 * null when the content differs. Raw bytes are tried first because an upstream
 * may itself serve CRLF.
 */
export function matchSdlSnapshot(
  bytes: Uint8Array,
  sdlHash: string,
): Uint8Array | null {
  if (hashBytes(bytes) === sdlHash) {
    return bytes;
  }
  const normalized = normalizeLocalSdl(bytes);
  return normalized.hash === sdlHash ? normalized.bytes : null;
}

/** Hash generated UTF-8 text with CRLF normalized to LF. */
export function hashArtifactText(text: string): string {
  return hashBytes(text.replaceAll("\r\n", "\n"));
}
