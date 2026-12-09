import * as path from "node:path";
import { normalizeToPosix } from "../lockfile.js";

/** Process exit codes documented in DESIGN.md §6.3. */
export const EXIT_CODES = {
  OK: 0,
  INVALID_OPERATIONS: 1,
  STALE: 2,
  TAMPERED: 3,
  UNREACHABLE: 4,
  CONFIG: 5,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/** Stable diagnostic identifiers used by every formatter. */
export type DiagnosticCode =
  | "CONFIG_ERROR"
  | "LOCKFILE_INVALID"
  | "SDL_MISSING"
  | "SDL_INVALID"
  | "DOCUMENT_PARSE_ERROR"
  | "SYNTAX_ERROR"
  | "INVALID_OPERATION"
  | "DUPLICATE_OPERATION"
  | "DUPLICATE_FRAGMENT"
  | "DYNAMIC_INTERPOLATION"
  | "CLIENT_DIRECTIVE_FIELD"
  | "TAMPERED_ARTIFACT"
  | "MISSING_ARTIFACT"
  | "STALE_ARTIFACT"
  | "STALE_SOURCE"
  | "SOURCE_UNREACHABLE"
  | "SOURCE_HEALTH_ERROR"
  | "RUNTIME_ERROR";

export type DiagnosticSeverity = "error" | "warning";

export interface Diagnostic {
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  message: string;
  /** Configured source name, when the diagnostic belongs to one. */
  source?: string;
  /** POSIX path relative to the config directory (or absolute when outside it). */
  file?: string;
  /** 1-based line. */
  line?: number;
  /** 1-based column. */
  column?: number;
  /** Human-readable remediation hint shown by the text formatter. */
  hint?: string;
}

/** Exit code implied by each diagnostic when its severity is `"error"`. */
const EXIT_CODE_BY_DIAGNOSTIC: Record<DiagnosticCode, Exclude<ExitCode, 0>> = {
  CONFIG_ERROR: EXIT_CODES.CONFIG,
  LOCKFILE_INVALID: EXIT_CODES.CONFIG,
  SDL_MISSING: EXIT_CODES.CONFIG,
  SDL_INVALID: EXIT_CODES.CONFIG,
  RUNTIME_ERROR: EXIT_CODES.CONFIG,
  DOCUMENT_PARSE_ERROR: EXIT_CODES.INVALID_OPERATIONS,
  SYNTAX_ERROR: EXIT_CODES.INVALID_OPERATIONS,
  INVALID_OPERATION: EXIT_CODES.INVALID_OPERATIONS,
  DUPLICATE_OPERATION: EXIT_CODES.INVALID_OPERATIONS,
  DUPLICATE_FRAGMENT: EXIT_CODES.INVALID_OPERATIONS,
  DYNAMIC_INTERPOLATION: EXIT_CODES.INVALID_OPERATIONS,
  CLIENT_DIRECTIVE_FIELD: EXIT_CODES.INVALID_OPERATIONS,
  TAMPERED_ARTIFACT: EXIT_CODES.TAMPERED,
  MISSING_ARTIFACT: EXIT_CODES.TAMPERED,
  STALE_ARTIFACT: EXIT_CODES.TAMPERED,
  STALE_SOURCE: EXIT_CODES.STALE,
  SOURCE_UNREACHABLE: EXIT_CODES.UNREACHABLE,
  SOURCE_HEALTH_ERROR: EXIT_CODES.UNREACHABLE,
};

/**
 * Deterministic exit-code precedence from docs/design-review.md #8:
 * 5 (config/invalid SDL) > 3 (tamper) > 1 (invalid operations) >
 * 4 (unreachable) > 2 (stale) > 0 (pass).
 *
 * Warnings never affect the exit code. Source ordering therefore cannot
 * change the result.
 */
const EXIT_CODE_PRECEDENCE: ReadonlyArray<Exclude<ExitCode, 0>> = [
  EXIT_CODES.CONFIG,
  EXIT_CODES.TAMPERED,
  EXIT_CODES.INVALID_OPERATIONS,
  EXIT_CODES.UNREACHABLE,
  EXIT_CODES.STALE,
];

export function computeExitCode(diagnostics: readonly Diagnostic[]): ExitCode {
  const candidates = new Set<Exclude<ExitCode, 0>>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") {
      candidates.add(EXIT_CODE_BY_DIAGNOSTIC[diagnostic.code]);
    }
  }
  for (const exitCode of EXIT_CODE_PRECEDENCE) {
    if (candidates.has(exitCode)) {
      return exitCode;
    }
  }
  return EXIT_CODES.OK;
}

export interface SourceReport {
  source: string;
  ok: boolean;
  /** POSIX path of the local SDL used for this source. */
  sdlPath?: string;
  documentCount: number;
  diagnostics: Diagnostic[];
}

export interface ValidationReport {
  ok: boolean;
  exitCode: ExitCode;
  sources: Record<string, SourceReport>;
  diagnostics: Diagnostic[];
}

/**
 * Render an absolute path for diagnostics: config-relative POSIX when inside
 * the config directory, absolute POSIX otherwise.
 */
export function toDisplayPath(configDir: string, absolutePath: string): string {
  const resolved = path.resolve(absolutePath);
  const relative = path.relative(path.resolve(configDir), resolved);
  if (relative.length === 0) {
    return normalizeToPosix(resolved);
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return normalizeToPosix(resolved);
  }
  return normalizeToPosix(relative);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
