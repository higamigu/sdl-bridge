import { promises as fs } from "node:fs";
import * as path from "node:path";
import { gqlPluckFromCodeString } from "@graphql-tools/graphql-tag-pluck";
import fg from "fast-glob";
import type { SourceConfig } from "../config.js";
import { toDisplayPath } from "./diagnostics.js";

/** Tagged-template identifiers plucked by default. */
export const DEFAULT_TAG_NAMES = ["gql", "graphql"] as const;

/** Annotation that suppresses dynamic-interpolation diagnostics. */
export const IGNORE_MARKER = "sdl-bridge-ignore";

const GRAPHQL_FILE_EXTENSIONS = new Set([".graphql", ".gql"]);
const TAGGED_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".mjs",
  ".cts",
  ".cjs",
]);
const DISCOVERY_IGNORES = ["**/node_modules/**", "**/.git/**", "**/dist/**"];

/** A GraphQL document extracted from a host file with exact coordinates. */
export interface PluckedTemplate {
  /** Absolute host file path. */
  file: string;
  /** POSIX display path relative to the config directory. */
  displayFile: string;
  /**
   * GraphQL text. Unresolvable interpolations are blanked with spaces so that
   * every surviving token keeps its original line/column position.
   */
  body: string;
  /** 1-based host line where `body` begins (immediately after the backtick). */
  line: number;
  /** 1-based host column where `body` begins. */
  column: number;
  /** True when an unresolvable `${...}` interpolation was blanked out. */
  dynamic: boolean;
}

export interface PluckDiagnostic {
  code: "DYNAMIC_INTERPOLATION" | "DOCUMENT_PARSE_ERROR";
  severity: "error" | "warning";
  message: string;
  file: string;
  displayFile: string;
  line?: number;
  column?: number;
}

export interface PluckFileOptions {
  configDir: string;
  tagNames?: readonly string[];
  failOnWarnings?: boolean;
  /** Override the display path (defaults to a config-relative POSIX path). */
  displayFile?: string;
}

export interface PluckFileResult {
  templates: PluckedTemplate[];
  diagnostics: PluckDiagnostic[];
}

export interface PluckDocumentsOptions {
  configDir: string;
  tagNames?: readonly string[];
  failOnWarnings?: boolean;
}

export interface PluckDocumentsResult extends PluckFileResult {
  /** Sorted absolute paths inspected by the plucker. */
  files: string[];
}

interface RawExpression {
  start: number;
  end: number;
  line: number;
  column: number;
  type: string;
  text: string;
}

interface RawTemplate {
  start: number;
  end: number;
  line: number;
  column: number;
  quasiStarts: number[];
  quasiEnds: number[];
  expressions: RawExpression[];
}

interface ScriptSpan {
  start: number;
  end: number;
  extension: string;
}

function isScriptExtension(extension: string): boolean {
  return extension === ".ts" || extension === ".tsx" || extension === ".js" || extension === ".jsx";
}

function vueScriptExtension(attributes: string): string {
  const match = /\blang\s*=\s*["']([^"']+)["']/i.exec(attributes);
  switch (match?.[1]?.toLowerCase()) {
    case "ts":
      return ".ts";
    case "tsx":
      return ".tsx";
    case "jsx":
      return ".jsx";
    default:
      return ".js";
  }
}

/**
 * Locate `<script>` / `<script setup>` bodies. Their original byte offsets are
 * retained so tag-pluck can be run against a masked copy of the SFC whose line
 * and column layout is byte-identical to the original file.
 */
function findScriptSpans(code: string): ScriptSpan[] {
  const spans: ScriptSpan[] = [];
  const openTag = /<script\b([^>]*)>/gi;
  for (;;) {
    const match = openTag.exec(code);
    if (match === null) {
      break;
    }
    if (match[0].endsWith("/>")) {
      continue;
    }
    const contentStart = match.index + match[0].length;
    const lower = code.toLowerCase();
    const closeIndex = lower.indexOf("</script", contentStart);
    if (closeIndex === -1) {
      break;
    }
    spans.push({
      start: contentStart,
      end: closeIndex,
      extension: vueScriptExtension(match[1] ?? ""),
    });
    openTag.lastIndex = closeIndex + "</script".length;
  }
  return spans;
}

/** Replace every non-newline character with a space, preserving all offsets. */
function maskOutside(code: string, spans: readonly ScriptSpan[]): string {
  const characters = code.split("");
  const included = new Set<number>();
  for (const span of spans) {
    for (let index = span.start; index < span.end; index += 1) {
      included.add(index);
    }
  }
  return characters
    .map((character, index) => {
      if (character === "\n" || character === "\r") {
        return character;
      }
      return included.has(index) ? character : " ";
    })
    .join("");
}

/** Blank a string while keeping newlines so following lines stay aligned. */
function blankPreservingNewlines(value: string): string {
  return value.replace(/[^\r\n]/g, " ");
}

function isIgnored(code: string, line: number): boolean {
  const lines = code.split(/\r\n|\n|\r/);
  const index = line - 1;
  if (lines[index]?.includes(IGNORE_MARKER) === true) {
    return true;
  }
  return index > 0 && lines[index - 1]?.includes(IGNORE_MARKER) === true;
}

/**
 * Find a fragment name in a statically evaluable interpolation (for example
 * `${gql\`fragment UserFields on User { id }\`}`). A bare identifier is *not*
 * static: it may resolve at runtime to anything.
 */
function staticFragmentName(expression: RawExpression): string | null {
  if (
    expression.type !== "TaggedTemplateExpression" &&
    expression.type !== "TemplateLiteral" &&
    expression.type !== "StringLiteral"
  ) {
    return null;
  }
  if (expression.type !== "StringLiteral" && expression.text.includes("${")) {
    return null;
  }
  const match = /\bfragment\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(expression.text);
  return match?.[1] ?? null;
}

function buildTemplate(
  file: string,
  displayFile: string,
  code: string,
  raw: RawTemplate,
  failOnWarnings: boolean,
): { template: PluckedTemplate | null; diagnostics: PluckDiagnostic[] } {
  const bodyStart = raw.start + 1;
  const bodyEnd = raw.end - 1;
  if (bodyEnd < bodyStart) {
    return { template: null, diagnostics: [] };
  }

  let body = code.slice(bodyStart, bodyEnd);
  const diagnostics: PluckDiagnostic[] = [];
  let dynamic = false;

  for (const [index, expression] of raw.expressions.entries()) {
    const spanStart = raw.quasiEnds[index];
    const spanEnd = raw.quasiStarts[index + 1];
    if (
      spanStart === undefined ||
      spanEnd === undefined ||
      spanStart < bodyStart ||
      spanEnd > bodyEnd
    ) {
      continue;
    }
    const relativeStart = spanStart - bodyStart;
    const relativeEnd = spanEnd - bodyStart;
    const originalSpan = body.slice(relativeStart, relativeEnd);
    const fragmentName = staticFragmentName(expression);

    if (fragmentName !== null) {
      // Keep the replacement the same length (and line count) so later tokens
      // keep their original coordinates. The fragment itself is plucked
      // separately. Only emit `fragmentName` when completing a `...${...}`
      // fragment spread; trailing `${gql\`fragment ...\`}` compositions are
      // blanked so they don't inject a bare top-level identifier.
      const blanked = blankPreservingNewlines(originalSpan);
      const precedesSpread = body.slice(0, relativeStart).trimEnd().endsWith("...");
      let replacement = blanked;
      if (precedesSpread) {
        const firstNewline = blanked.search(/[\r\n]/);
        const firstLineLen = firstNewline === -1 ? blanked.length : firstNewline;
        if (firstLineLen >= fragmentName.length + 1) {
          replacement = " " + fragmentName + blanked.slice(fragmentName.length + 1);
        } else if (firstLineLen >= fragmentName.length) {
          replacement = fragmentName + blanked.slice(fragmentName.length);
        }
      }
      body =
        body.slice(0, relativeStart) +
        replacement +
        body.slice(relativeEnd);
      continue;
    }

    dynamic = true;
    body =
      body.slice(0, relativeStart) +
      blankPreservingNewlines(originalSpan) +
      body.slice(relativeEnd);

    if (!isIgnored(code, expression.line)) {
      const snippet = expression.text.length > 80
        ? `${expression.text.slice(0, 77)}...`
        : expression.text;
      diagnostics.push({
        code: "DYNAMIC_INTERPOLATION",
        severity: failOnWarnings ? "error" : "warning",
        message:
          `Dynamic GraphQL interpolation \${${snippet}} cannot be statically validated. ` +
          `Annotate it with \`# ${IGNORE_MARKER}\` on the preceding or same line if intentional.`,
        file,
        displayFile,
        line: expression.line,
        column: expression.column,
      });
    }
  }

  // An escaped backtick inside a template literal is two source characters but
  // one GraphQL character. Keep offsets stable by replacing the backslash.
  body = body.replaceAll("\\`", " `");

  if (body.trim().length === 0) {
    return { template: null, diagnostics };
  }

  return {
    template: {
      file,
      displayFile,
      body,
      line: raw.line,
      // Babel columns are 0-based; +1 addresses the backtick, +1 the body.
      column: raw.column + 2,
      dynamic,
    },
    diagnostics,
  };
}

async function pluckTaggedCode(
  file: string,
  displayFile: string,
  code: string,
  parsePath: string,
  tagNames: readonly string[],
  failOnWarnings: boolean,
): Promise<PluckFileResult> {
  const templates: PluckedTemplate[] = [];
  const diagnostics: PluckDiagnostic[] = [];
  const records = new Map<number, RawTemplate>();

  try {
    await gqlPluckFromCodeString(parsePath, code, {
      globalGqlIdentifierName: [...tagNames],
      skipIndent: true,
      pluckStringFromFile(sourceCode, node) {
        const start = node.start;
        const end = node.end;
        const loc = node.loc;
        if (start == null || end == null || loc == null) {
          return "";
        }
        if (!records.has(start)) {
          const quasiStarts: number[] = [];
          const quasiEnds: number[] = [];
          for (const quasi of node.quasis) {
            if (quasi.start == null || quasi.end == null) {
              continue;
            }
            quasiStarts.push(quasi.start);
            quasiEnds.push(quasi.end);
          }
          const expressions: RawExpression[] = [];
          for (const expression of node.expressions) {
            if (expression.start == null || expression.end == null) {
              continue;
            }
            expressions.push({
              start: expression.start,
              end: expression.end,
              line: expression.loc?.start.line ?? loc.start.line,
              column: (expression.loc?.start.column ?? 0) + 1,
              type: expression.type,
              text: sourceCode.slice(expression.start, expression.end),
            });
          }
          records.set(start, {
            start,
            end,
            line: loc.start.line,
            column: loc.start.column,
            quasiStarts,
            quasiEnds,
            expressions,
          });
        }
        // The returned text is only used by tag-pluck internally; we rebuild
        // the document ourselves to preserve exact coordinates.
        return sourceCode.slice(start + 1, end - 1).replace(/\$\{[^}]*\}/g, "");
      },
    });
  } catch (error) {
    diagnostics.push({
      code: "DOCUMENT_PARSE_ERROR",
      severity: "error",
      message: `Failed to extract GraphQL documents: ${error instanceof Error ? error.message : String(error)}`,
      file,
      displayFile,
    });
    return { templates, diagnostics };
  }

  for (const raw of [...records.values()].sort((a, b) => a.start - b.start)) {
    const built = buildTemplate(file, displayFile, code, raw, failOnWarnings);
    diagnostics.push(...built.diagnostics);
    if (built.template !== null) {
      templates.push(built.template);
    }
  }
  return { templates, diagnostics };
}

/**
 * Extract raw `.graphql`/`.gql` documents or tagged templates from one file.
 * `.vue` SFCs are supported through a lightweight `<script>`/`<script setup>`
 * extractor that keeps byte offsets identical to the original file.
 */
export async function pluckFile(
  filePath: string,
  code: string,
  options: PluckFileOptions,
): Promise<PluckFileResult> {
  const file = path.resolve(filePath);
  const displayFile =
    options.displayFile ?? toDisplayPath(options.configDir, file);
  const extension = path.extname(file).toLowerCase();
  const tagNames = options.tagNames ?? DEFAULT_TAG_NAMES;
  const failOnWarnings = options.failOnWarnings ?? false;

  if (GRAPHQL_FILE_EXTENSIONS.has(extension)) {
    if (code.trim().length === 0) {
      return { templates: [], diagnostics: [] };
    }
    return {
      templates: [
        {
          file,
          displayFile,
          body: code,
          line: 1,
          column: 1,
          dynamic: false,
        },
      ],
      diagnostics: [],
    };
  }

  if (extension === ".vue") {
    const templates: PluckedTemplate[] = [];
    const diagnostics: PluckDiagnostic[] = [];
    for (const span of findScriptSpans(code)) {
      const masked = maskOutside(code, [span]);
      const result = await pluckTaggedCode(
        file,
        displayFile,
        masked,
        `${file}${isScriptExtension(span.extension) ? span.extension : ".js"}`,
        tagNames,
        failOnWarnings,
      );
      templates.push(...result.templates);
      diagnostics.push(...result.diagnostics);
    }
    return {
      templates: templates.sort((a, b) => a.line - b.line || a.column - b.column),
      diagnostics,
    };
  }

  if (!TAGGED_FILE_EXTENSIONS.has(extension)) {
    return { templates: [], diagnostics: [] };
  }

  return pluckTaggedCode(file, displayFile, code, file, tagNames, failOnWarnings);
}

function generatedOutputPaths(sourceConfig: SourceConfig, configDir: string): Set<string> {
  const outputs = new Set<string>();
  const sdlPath = sourceConfig.outputs.sdl?.path;
  if (sdlPath !== undefined) {
    outputs.add(path.resolve(configDir, sdlPath));
  }
  for (const generated of Object.keys(sourceConfig.outputs.codegen?.generates ?? {})) {
    outputs.add(path.resolve(configDir, generated));
  }
  for (const customOutput of sourceConfig.outputs.custom?.outputs ?? []) {
    outputs.add(path.resolve(configDir, customOutput));
  }
  return outputs;
}

/**
 * Expand `source.documents` with fast-glob, ignoring dependencies, VCS data,
 * build output, and the source's own generated artifacts.
 */
export async function pluckDocuments(
  _sourceName: string,
  sourceConfig: SourceConfig,
  options: PluckDocumentsOptions,
): Promise<PluckDocumentsResult> {
  const configDir = path.resolve(options.configDir);
  const patterns = sourceConfig.documents
    .map((pattern) => pattern.replaceAll("\\", "/"))
    .filter((pattern) => pattern.length > 0);
  if (patterns.length === 0) {
    return { files: [], templates: [], diagnostics: [] };
  }

  const generated = generatedOutputPaths(sourceConfig, configDir);
  const matches = await fg(patterns, {
    cwd: configDir,
    absolute: true,
    onlyFiles: true,
    unique: true,
    dot: false,
    ignore: DISCOVERY_IGNORES,
  });

  const generatedDirs = [...generated].map((entry) =>
    entry.endsWith(path.sep) ? entry : `${entry}${path.sep}`,
  );
  const files = matches
    .map((match) => path.resolve(match))
    .filter(
      (match) =>
        !generated.has(match) &&
        !generatedDirs.some((dir) => match.startsWith(dir)),
    )
    .sort();
  const templates: PluckedTemplate[] = [];
  const diagnostics: PluckDiagnostic[] = [];

  for (const file of files) {
    let code: string;
    try {
      code = await fs.readFile(file, "utf8");
    } catch (error) {
      diagnostics.push({
        code: "DOCUMENT_PARSE_ERROR",
        severity: "error",
        message: `Failed to read document: ${error instanceof Error ? error.message : String(error)}`,
        file,
        displayFile: toDisplayPath(configDir, file),
      });
      continue;
    }
    const result = await pluckFile(file, code, {
      configDir,
      ...(options.tagNames === undefined ? {} : { tagNames: options.tagNames }),
      ...(options.failOnWarnings === undefined
        ? {}
        : { failOnWarnings: options.failOnWarnings }),
    });
    templates.push(...result.templates);
    diagnostics.push(...result.diagnostics);
  }

  return { files, templates, diagnostics };
}
