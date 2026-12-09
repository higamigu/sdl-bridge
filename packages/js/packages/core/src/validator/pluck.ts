import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  parse as parseBabelSource,
  type ParserOptions,
  type ParserPlugin,
} from "@babel/parser";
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
export const DISCOVERY_IGNORES = ["**/node_modules/**", "**/.git/**", "**/dist/**"];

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
  /** Explicit interpolated-expression to fragment-name fallback map. */
  fragmentAliases?: Record<string, string>;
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
  /** Explicit interpolated-expression to fragment-name fallback map. */
  fragmentAliases?: Record<string, string>;
  /** Additional resolved file paths to exclude from document discovery. */
  excludePaths?: readonly string[];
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

/**
 * Insert a fragment name into an already-blanked interpolation while keeping
 * its exact length when possible. GraphQL ignores whitespace, so a name may be
 * placed on a later line when the interpolation spans multiple lines.
 */
function placeFragmentNameInBlank(blanked: string, fragmentName: string): string {
  let lineStart = 0;
  for (;;) {
    const relativeNewline = blanked.slice(lineStart).search(/[\r\n]/);
    const lineEnd = relativeNewline === -1 ? blanked.length : lineStart + relativeNewline;
    const lineLength = lineEnd - lineStart;
    if (lineLength >= fragmentName.length) {
      const prefix =
        lineStart === 0 && lineLength >= fragmentName.length + 1 ? " " : "";
      return (
        blanked.slice(0, lineStart) +
        prefix +
        fragmentName +
        blanked.slice(lineStart + prefix.length + fragmentName.length)
      );
    }
    if (relativeNewline === -1) {
      return fragmentName + blanked.replace(/[^\r\n]/g, "");
    }
    lineStart =
      lineEnd +
      (blanked[lineEnd] === "\r" && blanked[lineEnd + 1] === "\n" ? 2 : 1);
    if (lineStart >= blanked.length) {
      return fragmentName + blanked.replace(/[^\r\n]/g, "");
    }
  }
}

interface AstRecord {
  type?: unknown;
  [key: string]: unknown;
}

interface ImportRef {
  source: string;
  /** Imported binding name, or `null` for `import * as name`. */
  imported: string | null;
}

interface FileSymbols {
  /** Local identifier -> fragment name. */
  fragments: Map<string, string>;
  /** Local object identifier -> property name -> fragment name. */
  objects: Map<string, Map<string, string>>;
  /** Local identifier aliases (`const copy = original`). */
  aliases: Map<string, string>;
  imports: Map<string, ImportRef>;
  /** Exported name -> local identifier name. */
  exports: Map<string, string>;
  /** Object literal properties whose value is another identifier. */
  pendingObjectValues: Array<{
    objectName: string;
    propertyName: string;
    identifier: string;
  }>;
}

interface FragmentSymbols {
  fragments: ReadonlyMap<string, string>;
  objects: ReadonlyMap<string, ReadonlyMap<string, string>>;
  aliases: ReadonlyMap<string, string>;
}

const SKIPPED_AST_KEYS = new Set([
  "type",
  "loc",
  "start",
  "end",
  "range",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "tokens",
  "extra",
]);

const WRAPPER_EXPRESSION_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
]);

const MODULE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
] as const;

function isAstRecord(value: unknown): value is AstRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function forEachAstNode(value: unknown, visit: (node: AstRecord) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      forEachAstNode(item, visit);
    }
    return;
  }
  if (!isAstRecord(value)) {
    return;
  }
  if (typeof value.type === "string") {
    visit(value);
  }
  for (const [key, child] of Object.entries(value)) {
    if (SKIPPED_AST_KEYS.has(key)) {
      continue;
    }
    forEachAstNode(child, visit);
  }
}

function unwrapExpression(value: unknown): unknown {
  let current = value;
  while (
    isAstRecord(current) &&
    typeof current.type === "string" &&
    WRAPPER_EXPRESSION_TYPES.has(current.type)
  ) {
    current = current.expression;
  }
  return current;
}

function readNodeName(value: unknown): string | null {
  if (!isAstRecord(value)) {
    return null;
  }
  if (value.type === "Identifier" && typeof value.name === "string") {
    return value.name;
  }
  if (value.type === "StringLiteral" && typeof value.value === "string") {
    return value.value;
  }
  return null;
}

function templateLiteralText(node: AstRecord): string {
  const quasis = node.quasis;
  if (!Array.isArray(quasis)) {
    return "";
  }
  const parts: string[] = [];
  for (const quasi of quasis) {
    if (!isAstRecord(quasi) || !isAstRecord(quasi.value)) {
      continue;
    }
    if (typeof quasi.value.raw === "string") {
      parts.push(quasi.value.raw);
    }
  }
  return parts.join(" ");
}

function fragmentNameFromTemplate(node: AstRecord): string | null {
  const text = templateLiteralText(node);
  return /\bfragment\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(text)?.[1] ?? null;
}

function taggedTemplateTagName(node: AstRecord): string | null {
  const tag = node.tag;
  if (!isAstRecord(tag)) {
    return null;
  }
  return tag.type === "Identifier" && typeof tag.name === "string"
    ? tag.name
    : null;
}

function createFileSymbols(): FileSymbols {
  return {
    fragments: new Map(),
    objects: new Map(),
    aliases: new Map(),
    imports: new Map(),
    exports: new Map(),
    pendingObjectValues: [],
  };
}

function babelParserOptions(parsePath: string): ParserOptions {
  const extension = path.extname(parsePath).toLowerCase();
  const isTypeScript = [".ts", ".tsx", ".mts", ".cts"].includes(extension);
  const isJsx = [".jsx", ".tsx"].includes(extension);
  const plugins: ParserPlugin[] = [
    "decorators-legacy",
    "classProperties",
    "classPrivateProperties",
    "classPrivateMethods",
    "dynamicImport",
    "importMeta",
    "importAttributes",
    "explicitResourceManagement",
    "topLevelAwait",
  ];
  if (isTypeScript) {
    plugins.push("typescript");
  }
  if (isJsx) {
    plugins.push("jsx");
  }
  return {
    sourceType: "unambiguous",
    plugins,
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    attachComment: false,
  };
}

function collectObjectProperties(
  node: AstRecord,
  objectName: string,
  symbols: FileSymbols,
  tagNames: ReadonlySet<string>,
): void {
  const properties = node.properties;
  if (!Array.isArray(properties)) {
    return;
  }
  const map = new Map<string, string>();
  for (const property of properties) {
    if (!isAstRecord(property) || property.type !== "ObjectProperty") {
      continue;
    }
    const propertyName = readNodeName(property.key);
    if (propertyName === null) {
      continue;
    }
    const value = unwrapExpression(property.value);
    if (!isAstRecord(value)) {
      continue;
    }
    if (value.type === "TaggedTemplateExpression") {
      const tagName = taggedTemplateTagName(value);
      if (tagName !== null && tagNames.has(tagName) && isAstRecord(value.quasi)) {
        const fragmentName = fragmentNameFromTemplate(value.quasi);
        if (fragmentName !== null) {
          map.set(propertyName, fragmentName);
        }
      }
      continue;
    }
    if (value.type === "Identifier" && typeof value.name === "string") {
      symbols.pendingObjectValues.push({
        objectName,
        propertyName,
        identifier: value.name,
      });
    }
  }
  if (map.size > 0) {
    symbols.objects.set(objectName, map);
  }
}

function collectVariableDeclaration(
  node: AstRecord,
  symbols: FileSymbols,
  tagNames: ReadonlySet<string>,
): void {
  const declarations = node.declarations;
  if (!Array.isArray(declarations)) {
    return;
  }
  for (const declarator of declarations) {
    if (!isAstRecord(declarator)) {
      continue;
    }
    const id = declarator.id;
    if (
      !isAstRecord(id) ||
      id.type !== "Identifier" ||
      typeof id.name !== "string"
    ) {
      continue;
    }
    const init = unwrapExpression(declarator.init);
    if (!isAstRecord(init)) {
      continue;
    }
    if (init.type === "TaggedTemplateExpression") {
      const tagName = taggedTemplateTagName(init);
      if (tagName !== null && tagNames.has(tagName) && isAstRecord(init.quasi)) {
        const fragmentName = fragmentNameFromTemplate(init.quasi);
        if (fragmentName !== null) {
          symbols.fragments.set(id.name, fragmentName);
        }
      }
      continue;
    }
    if (init.type === "ObjectExpression") {
      collectObjectProperties(init, id.name, symbols, tagNames);
      continue;
    }
    if (init.type === "Identifier" && typeof init.name === "string") {
      symbols.aliases.set(id.name, init.name);
    }
  }
}

function collectImportDeclaration(node: AstRecord, symbols: FileSymbols): void {
  const source = readNodeName(node.source);
  if (source === null) {
    return;
  }
  const specifiers = node.specifiers;
  if (!Array.isArray(specifiers)) {
    return;
  }
  for (const specifier of specifiers) {
    if (!isAstRecord(specifier) || !isAstRecord(specifier.local)) {
      continue;
    }
    const local = readNodeName(specifier.local);
    if (local === null) {
      continue;
    }
    if (specifier.type === "ImportNamespaceSpecifier") {
      symbols.imports.set(local, { source, imported: null });
      continue;
    }
    if (specifier.type === "ImportDefaultSpecifier") {
      symbols.imports.set(local, { source, imported: "default" });
      continue;
    }
    if (specifier.type === "ImportSpecifier") {
      const imported = readNodeName(specifier.imported);
      if (imported !== null) {
        symbols.imports.set(local, { source, imported });
      }
    }
  }
}

function collectExportDeclaration(node: AstRecord, symbols: FileSymbols): void {
  const declaration = node.declaration;
  if (isAstRecord(declaration) && declaration.type === "VariableDeclaration") {
    const declarations = declaration.declarations;
    if (Array.isArray(declarations)) {
      for (const declarator of declarations) {
        if (!isAstRecord(declarator) || !isAstRecord(declarator.id)) {
          continue;
        }
        const name = readNodeName(declarator.id);
        if (name !== null) {
          symbols.exports.set(name, name);
        }
      }
    }
  }
  const specifiers = node.specifiers;
  if (!Array.isArray(specifiers)) {
    return;
  }
  for (const specifier of specifiers) {
    if (!isAstRecord(specifier) || specifier.type !== "ExportSpecifier") {
      continue;
    }
    const local = readNodeName(specifier.local);
    const exported = readNodeName(specifier.exported);
    if (local !== null && exported !== null) {
      symbols.exports.set(exported, local);
    }
  }
}

function resolveIdentifierAliases(symbols: FileSymbols): void {
  const resolve = (name: string, seen: Set<string>): string | null => {
    const direct = symbols.fragments.get(name);
    if (direct !== undefined) {
      return direct;
    }
    const target = symbols.aliases.get(name);
    if (target === undefined || seen.has(target)) {
      return null;
    }
    seen.add(target);
    return resolve(target, seen);
  };

  for (const name of [...symbols.aliases.keys()]) {
    const fragmentName = resolve(name, new Set([name]));
    if (fragmentName !== null) {
      symbols.fragments.set(name, fragmentName);
    }
  }
  for (const pending of symbols.pendingObjectValues) {
    const fragmentName = symbols.fragments.get(pending.identifier);
    if (fragmentName === undefined) {
      continue;
    }
    const object = symbols.objects.get(pending.objectName);
    if (object !== undefined) {
      object.set(pending.propertyName, fragmentName);
    } else {
      symbols.objects.set(
        pending.objectName,
        new Map([[pending.propertyName, fragmentName]]),
      );
    }
  }
}

function extractFileSymbols(
  code: string,
  parsePath: string,
  tagNames: readonly string[],
): FileSymbols {
  const symbols = createFileSymbols();
  const tagSet = new Set(tagNames);
  let ast: unknown;
  try {
    ast = parseBabelSource(code, babelParserOptions(parsePath));
  } catch {
    return symbols;
  }
  forEachAstNode(ast, (node) => {
    switch (node.type) {
      case "ImportDeclaration":
        collectImportDeclaration(node, symbols);
        break;
      case "ExportNamedDeclaration":
        collectExportDeclaration(node, symbols);
        break;
      case "VariableDeclaration":
        collectVariableDeclaration(node, symbols, tagSet);
        break;
      default:
        break;
    }
  });
  resolveIdentifierAliases(symbols);
  return symbols;
}

function buildFileSymbols(
  file: string,
  code: string,
  tagNames: readonly string[],
): FileSymbols {
  if (path.extname(file).toLowerCase() !== ".vue") {
    return extractFileSymbols(code, file, tagNames);
  }
  const merged = createFileSymbols();
  for (const span of findScriptSpans(code)) {
    const masked = maskOutside(code, [span]);
    const symbols = extractFileSymbols(
      masked,
      `${file}${isScriptExtension(span.extension) ? span.extension : ".js"}`,
      tagNames,
    );
    for (const [name, fragmentName] of symbols.fragments) {
      merged.fragments.set(name, fragmentName);
    }
    for (const [name, object] of symbols.objects) {
      merged.objects.set(name, object);
    }
    for (const [name, alias] of symbols.aliases) {
      merged.aliases.set(name, alias);
    }
    for (const [name, importRef] of symbols.imports) {
      merged.imports.set(name, importRef);
    }
    for (const [name, local] of symbols.exports) {
      merged.exports.set(name, local);
    }
    merged.pendingObjectValues.push(...symbols.pendingObjectValues);
  }
  resolveIdentifierAliases(merged);
  return merged;
}

function resolveImportPath(
  importer: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(importer), specifier);
  const candidates = [base];
  const swap: Record<string, readonly string[]> = {
    ".js": [".ts", ".tsx", ".mts", ".cts"],
    ".jsx": [".tsx"],
    ".mjs": [".mts"],
    ".cjs": [".cts"],
  };
  const extension = path.extname(base).toLowerCase();
  const stem = base.slice(0, base.length - extension.length);
  for (const replacement of swap[extension] ?? []) {
    candidates.push(`${stem}${replacement}`);
  }
  for (const candidateExtension of MODULE_EXTENSIONS) {
    candidates.push(`${base}${candidateExtension}`);
  }
  for (const candidateExtension of MODULE_EXTENSIONS) {
    candidates.push(path.join(base, `index${candidateExtension}`));
  }
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

function mergeImportedSymbols(
  importer: string,
  local: FileSymbols,
  modules: ReadonlyMap<string, FileSymbols>,
  files: ReadonlySet<string>,
  aliases: Readonly<Record<string, string>>,
): FragmentSymbols {
  const fragments = new Map(local.fragments);
  const objects = new Map(
    [...local.objects].map(([name, object]) => [name, new Map(object)] as const),
  );

  for (const [localName, importRef] of local.imports) {
    const targetPath = resolveImportPath(importer, importRef.source, files);
    const target = targetPath === null ? undefined : modules.get(targetPath);
    if (target === undefined) {
      continue;
    }
    if (importRef.imported === null) {
      const namespace = new Map<string, string>();
      for (const [exportedName, localTargetName] of target.exports) {
        const fragmentName = target.fragments.get(localTargetName);
        if (fragmentName !== undefined) {
          namespace.set(exportedName, fragmentName);
        }
      }
      if (namespace.size > 0) {
        objects.set(localName, namespace);
      }
      continue;
    }
    const targetLocalName = target.exports.get(importRef.imported);
    if (targetLocalName === undefined) {
      continue;
    }
    const fragmentName = target.fragments.get(targetLocalName);
    if (fragmentName !== undefined) {
      fragments.set(localName, fragmentName);
    }
    const object = target.objects.get(targetLocalName);
    if (object !== undefined) {
      objects.set(localName, new Map(object));
    }
  }

  return {
    fragments,
    objects,
    aliases: new Map(Object.entries(aliases)),
  };
}

function localFragmentSymbols(
  local: FileSymbols,
  aliases: Readonly<Record<string, string>> | undefined,
): FragmentSymbols {
  return {
    fragments: local.fragments,
    objects: local.objects,
    aliases: new Map(Object.entries(aliases ?? {})),
  };
}

function memberExpressionKey(text: string): { object: string; property: string } | null {
  const match =
    /^\s*([_$A-Za-z][_$0-9A-Za-z]*)\s*\.\s*([_$A-Za-z][_$0-9A-Za-z]*)\s*$/.exec(
      text,
    );
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  return { object: match[1], property: match[2] };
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
 * Find a fragment name in a statically evaluable interpolation. Inline
 * fragment literals are handled directly; identifiers and object member
 * expressions resolve through the file-level symbol table (or the explicit
 * `fragmentAliases` fallback). Unknown identifiers remain dynamic.
 */
function staticFragmentName(
  expression: RawExpression,
  symbols: FragmentSymbols,
): string | null {
  const trimmed = expression.text.trim();
  if (expression.type === "Identifier") {
    return symbols.fragments.get(trimmed) ?? symbols.aliases.get(trimmed) ?? null;
  }
  if (
    expression.type === "MemberExpression" ||
    expression.type === "OptionalMemberExpression"
  ) {
    const member = memberExpressionKey(trimmed);
    if (member === null) {
      return null;
    }
    const fragmentName = symbols.objects.get(member.object)?.get(member.property);
    if (fragmentName !== undefined) {
      return fragmentName;
    }
    return (
      symbols.aliases.get(`${member.object}.${member.property}`) ??
      symbols.aliases.get(trimmed) ??
      null
    );
  }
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
  symbols: FragmentSymbols,
): { template: PluckedTemplate | null; diagnostics: PluckDiagnostic[] } {
  const bodyStart = raw.start + 1;
  const bodyEnd = raw.end - 1;
  if (bodyEnd < bodyStart) {
    return { template: null, diagnostics: [] };
  }

  let body = code.slice(bodyStart, bodyEnd);
  const diagnostics: PluckDiagnostic[] = [];
  let dynamic = false;
  let offsetDelta = 0;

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
    const relativeStart = spanStart - bodyStart + offsetDelta;
    const relativeEnd = spanEnd - bodyStart + offsetDelta;
    const originalSpan = body.slice(relativeStart, relativeEnd);
    const fragmentName = staticFragmentName(expression, symbols);

    if (fragmentName !== null) {
      // Keep the replacement the same length (and line count) so later tokens
      // keep their original coordinates. The fragment itself is plucked
      // separately. Only emit `fragmentName` when completing a `...${...}`
      // fragment spread; trailing `${gql\`fragment ...\`}` compositions are
      // blanked so they don't inject a bare top-level identifier.
      const blanked = blankPreservingNewlines(originalSpan);
      const precedesSpread = body.slice(0, relativeStart).trimEnd().endsWith("...");
      const replacement = precedesSpread
        ? placeFragmentNameInBlank(blanked, fragmentName)
        : blanked;
      body =
        body.slice(0, relativeStart) +
        replacement +
        body.slice(relativeEnd);
      offsetDelta += replacement.length - originalSpan.length;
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
  symbols: FragmentSymbols,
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
    const built = buildTemplate(
      file,
      displayFile,
      code,
      raw,
      failOnWarnings,
      symbols,
    );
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
  const tagNames = options.tagNames ?? DEFAULT_TAG_NAMES;
  const local = buildFileSymbols(file, code, tagNames);
  return pluckFileWithSymbols(
    file,
    code,
    options,
    localFragmentSymbols(local, options.fragmentAliases),
  );
}

async function pluckFileWithSymbols(
  file: string,
  code: string,
  options: PluckFileOptions,
  symbols: FragmentSymbols,
): Promise<PluckFileResult> {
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
        symbols,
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

  return pluckTaggedCode(
    file,
    displayFile,
    code,
    file,
    tagNames,
    failOnWarnings,
    symbols,
  );
}

/** Absolute paths (or glob keys) this source generates and must not treat as input. */
export function generatedOutputPaths(sourceConfig: SourceConfig, configDir: string): Set<string> {
  const outputs = new Set<string>();
  const sdlPath = sourceConfig.outputs.sdl?.path;
  if (sdlPath !== undefined) {
    outputs.add(path.resolve(configDir, sdlPath));
  }
  const codegen = sourceConfig.outputs.codegen;
  if (codegen !== undefined) {
    const codegenCwd =
      typeof codegen.options?.cwd === "string"
        ? path.resolve(configDir, codegen.options.cwd)
        : path.resolve(configDir);
    for (const generated of Object.keys(codegen.generates ?? {})) {
      outputs.add(
        path.isAbsolute(generated)
          ? path.resolve(generated)
          : path.resolve(codegenCwd, generated),
      );
    }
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
  for (const excluded of options.excludePaths ?? []) {
    generated.add(path.resolve(configDir, excluded));
  }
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
  const tagNames = options.tagNames ?? DEFAULT_TAG_NAMES;
  const contents = new Map<string, string>();

  for (const file of files) {
    try {
      contents.set(file, await fs.readFile(file, "utf8"));
    } catch (error) {
      diagnostics.push({
        code: "DOCUMENT_PARSE_ERROR",
        severity: "error",
        message: `Failed to read document: ${error instanceof Error ? error.message : String(error)}`,
        file,
        displayFile: toDisplayPath(configDir, file),
      });
    }
  }

  const fileSymbols = new Map<string, FileSymbols>();
  for (const [file, code] of contents) {
    const extension = path.extname(file).toLowerCase();
    fileSymbols.set(
      file,
      TAGGED_FILE_EXTENSIONS.has(extension) || extension === ".vue"
        ? buildFileSymbols(file, code, tagNames)
        : createFileSymbols(),
    );
  }
  const symbolFiles = new Set(fileSymbols.keys());

  for (const [file, code] of contents) {
    const local = fileSymbols.get(file) ?? createFileSymbols();
    const symbols = mergeImportedSymbols(
      file,
      local,
      fileSymbols,
      symbolFiles,
      options.fragmentAliases ?? {},
    );
    const result = await pluckFileWithSymbols(
      file,
      code,
      {
        configDir,
        ...(options.tagNames === undefined ? {} : { tagNames: options.tagNames }),
        ...(options.failOnWarnings === undefined
          ? {}
          : { failOnWarnings: options.failOnWarnings }),
        ...(options.fragmentAliases === undefined
          ? {}
          : { fragmentAliases: options.fragmentAliases }),
      },
      symbols,
    );
    templates.push(...result.templates);
    diagnostics.push(...result.diagnostics);
  }

  return { files, templates, diagnostics };
}
