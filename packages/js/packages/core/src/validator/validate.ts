import * as path from "node:path";
import {
  GraphQLError,
  Kind,
  LoneAnonymousOperationRule,
  NoUnusedFragmentsRule,
  Source,
  TypeInfo,
  UniqueFragmentNamesRule,
  UniqueOperationNamesRule,
  buildSchema,
  extendSchema,
  parse,
  specifiedRules,
  validate as validateGraphQL,
  visit,
  visitWithTypeInfo,
  type ASTNode,
  type DefinitionNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLSchema,
  type InlineFragmentNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import { readFileIfExists } from "../atomic-fs.js";
import {
  validateConfig,
  type SdlBridgeConfig,
  type SourceConfig,
  type ValidationRulePolicy,
} from "../config.js";
import { ConfigError } from "../errors.js";
import { DEFAULT_LOCKFILE_NAME, readLockfile, type Lockfile } from "../lockfile.js";
import { CACHE_DIRECTORY } from "../pipeline/runner.js";
import { isInlineClientSdl } from "./client-schema.js";
import {
  computeExitCode,
  errorMessage,
  toDisplayPath,
  type Diagnostic,
  type DiagnosticCode,
  type DiagnosticSeverity,
  type SourceReport,
  type ValidationReport,
} from "./diagnostics.js";
import { collectGeneratedOutputs, recordedOutputs } from "./discover.js";
import {
  pluckDocuments,
  type PluckDiagnostic,
  type PluckedTemplate,
} from "./pluck.js";

export interface ValidateOptions {
  /** Config file directory; relative document/output paths resolve here. */
  configDir?: string;
  /** Config path used in diagnostics. */
  configPath?: string;
  /** Optional subset of configured sources (repeatable --source). */
  sourceNames?: string[];
}

interface ParsedDocument {
  source: Source;
  template: PluckedTemplate;
  definitions: readonly DefinitionNode[];
}

interface FragmentEntry {
  definition: FragmentDefinitionNode;
  template: PluckedTemplate;
}

interface ValidationPolicy {
  noUnusedFragments: ValidationRulePolicy;
  loneAnonymousOperation: ValidationRulePolicy;
  uniqueOperationNames: ValidationRulePolicy;
  requireNamedOperations: boolean;
  clientDirectives: ReadonlySet<string>;
  failOnWarnings: boolean;
}

interface NameOccurrence {
  name: string;
  kind: "operation" | "fragment";
  file: string;
  line: number;
  column: number;
}

const DEFAULT_VALIDATION_RULES = {
  noUnusedFragments: "warn",
  loneAnonymousOperation: "error",
  uniqueOperationNames: "error",
} as const;

function resolveValidationPolicy(
  configured: ValidationRulePolicy | undefined,
  fallback: ValidationRulePolicy,
): ValidationRulePolicy {
  return configured ?? fallback;
}

function policySeverity(
  policy: Exclude<ValidationRulePolicy, "off">,
  failOnWarnings: boolean,
): DiagnosticSeverity {
  if (policy === "error") {
    return "error";
  }
  return failOnWarnings ? "error" : "warning";
}

function dedupeDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const unique: Diagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = [
      diagnostic.code,
      diagnostic.severity,
      diagnostic.file ?? "",
      diagnostic.line ?? 0,
      diagnostic.column ?? 0,
      diagnostic.message,
    ].join("\u0000");
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(diagnostic);
    }
  }
  return unique;
}

/** Resolve the local SDL path, including the documented cache fallback. */
export function resolveSdlPath(
  sourceName: string,
  sourceConfig: SourceConfig,
  configDir: string,
): string {
  const configured = sourceConfig.outputs.sdl?.path;
  if (configured !== undefined) {
    return path.resolve(configDir, configured);
  }
  return path.join(
    configDir,
    CACHE_DIRECTORY,
    `${encodeURIComponent(sourceName)}.schema.graphql`,
  );
}

/** Select configured sources, preserving user order and rejecting unknown names. */
export function selectSources(
  config: SdlBridgeConfig,
  sourceNames?: readonly string[],
): Array<[string, SourceConfig]> {
  if (sourceNames === undefined || sourceNames.length === 0) {
    return Object.entries(config.sources);
  }
  const unique = [...new Set(sourceNames)];
  const missing = unique.filter((name) => config.sources[name] === undefined);
  if (missing.length > 0) {
    throw new ConfigError(
      `Unknown source${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. ` +
        `Configured sources: ${Object.keys(config.sources).join(", ")}`,
    );
  }
  return unique.map((name) => [name, config.sources[name]!]);
}

export function failureReport(
  message: string,
  options: { code?: DiagnosticCode; source?: string } = {},
): ValidationReport {
  const diagnostic: Diagnostic = {
    code: options.code ?? "CONFIG_ERROR",
    severity: "error",
    message,
    ...(options.source === undefined ? {} : { source: options.source }),
  };
  return {
    ok: false,
    exitCode: computeExitCode([diagnostic]),
    sources: {},
    diagnostics: [diagnostic],
  };
}

function mapRelative(
  template: PluckedTemplate,
  line: number,
  column: number,
): { line: number; column: number } {
  return {
    line: template.line + line - 1,
    column: line === 1 ? template.column + column - 1 : column,
  };
}

function locationForNode(
  template: PluckedTemplate,
  node: { loc?: { startToken: { line: number; column: number } } | null } | null | undefined,
): { line: number; column: number } | undefined {
  const token = node?.loc?.startToken;
  return token === undefined ? undefined : mapRelative(template, token.line, token.column);
}

function pluckDiagnosticToDiagnostic(
  sourceName: string,
  diagnostic: PluckDiagnostic,
): Diagnostic {
  return {
    code: diagnostic.code,
    severity: diagnostic.severity,
    message: diagnostic.message,
    source: sourceName,
    file: diagnostic.displayFile,
    ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
    ...(diagnostic.column === undefined ? {} : { column: diagnostic.column }),
  };
}

function schemaDiagnostics(
  sourceName: string,
  sdlDisplayPath: string,
  error: unknown,
): Diagnostic[] {
  if (error instanceof GraphQLError) {
    const first = error.locations?.[0];
    return [
      {
        code: "SDL_INVALID",
        severity: "error",
        message: `Invalid local SDL ${sdlDisplayPath}: ${error.message}`,
        source: sourceName,
        file: sdlDisplayPath,
        ...(first === undefined ? {} : { line: first.line, column: first.column }),
        hint: "Regenerate the local SDL with: npx sdl-bridge sync",
      },
    ];
  }
  return [
    {
      code: "SDL_INVALID",
      severity: "error",
      message: `Failed to parse local SDL ${sdlDisplayPath}: ${errorMessage(error)}`,
      source: sourceName,
      file: sdlDisplayPath,
      hint: "Regenerate the local SDL with: npx sdl-bridge sync",
    },
  ];
}

interface ClientSchemaResult {
  document: DocumentNode | null;
  diagnostics: Diagnostic[];
}

async function loadClientSchema(
  sourceName: string,
  validation: SdlBridgeConfig["validation"],
  configDir: string,
): Promise<ClientSchemaResult> {
  const configured = validation?.clientSchema;
  if (configured === undefined) {
    return { document: null, diagnostics: [] };
  }

  let sdl: string;
  let displayPath: string | undefined;
  if (isInlineClientSdl(configured)) {
    sdl = configured;
  } else {
    const absolute = path.resolve(configDir, configured);
    displayPath = toDisplayPath(configDir, absolute);
    let bytes: Buffer | null;
    try {
      bytes = await readFileIfExists(absolute);
    } catch (error) {
      return {
        document: null,
        diagnostics: [
          {
            code: "CONFIG_ERROR",
            severity: "error",
            message: `Failed to read client schema ${displayPath}: ${errorMessage(error)}`,
            source: sourceName,
            file: displayPath,
          },
        ],
      };
    }
    if (bytes === null) {
      return {
        document: null,
        diagnostics: [
          {
            code: "CONFIG_ERROR",
            severity: "error",
            message: `Client schema not found: ${displayPath}.`,
            source: sourceName,
            file: displayPath,
            hint: "Set validation.clientSchema to inline SDL or a valid .graphql path.",
          },
        ],
      };
    }
    sdl = bytes.toString("utf8");
  }

  try {
    return {
      document: parse(
        new Source(sdl, displayPath ?? "<validation.clientSchema>"),
      ),
      diagnostics: [],
    };
  } catch (error) {
    const syntaxError = error instanceof GraphQLError ? error : undefined;
    const location = syntaxError?.locations?.[0];
    return {
      document: null,
      diagnostics: [
        {
          code: "SDL_INVALID",
          severity: "error",
          message: `Invalid client schema${displayPath === undefined ? "" : ` ${displayPath}`}: ${
            syntaxError?.message ?? errorMessage(error)
          }`,
          source: sourceName,
          ...(displayPath === undefined ? {} : { file: displayPath }),
          ...(location === undefined
            ? {}
            : { line: location.line, column: location.column }),
          hint: "Fix validation.clientSchema so it parses as GraphQL SDL.",
        },
      ],
    };
  }
}

function extensionKindFor(kind: string): Kind | null {
  switch (kind) {
    case Kind.SCALAR_TYPE_DEFINITION:
      return Kind.SCALAR_TYPE_EXTENSION;
    case Kind.OBJECT_TYPE_DEFINITION:
      return Kind.OBJECT_TYPE_EXTENSION;
    case Kind.INTERFACE_TYPE_DEFINITION:
      return Kind.INTERFACE_TYPE_EXTENSION;
    case Kind.UNION_TYPE_DEFINITION:
      return Kind.UNION_TYPE_EXTENSION;
    case Kind.ENUM_TYPE_DEFINITION:
      return Kind.ENUM_TYPE_EXTENSION;
    case Kind.INPUT_OBJECT_TYPE_DEFINITION:
      return Kind.INPUT_OBJECT_TYPE_EXTENSION;
    default:
      return null;
  }
}

/**
 * Treat client-schema type definitions for existing server types as
 * extensions. This lets users write `type Query { clientField: ... }` as well
 * as the stricter `extend type Query { ... }`.
 */
function adaptClientDocumentToSchema(
  schema: GraphQLSchema,
  document: DocumentNode,
): DocumentNode {
  const definitions = document.definitions.map((definition) => {
    const extensionKind = extensionKindFor(definition.kind);
    if (extensionKind === null || !("name" in definition)) {
      return definition;
    }
    const name = definition.name?.value;
    if (name === undefined || schema.getType(name) === undefined) {
      return definition;
    }
    return { ...definition, kind: extensionKind } as DefinitionNode;
  });
  return { kind: Kind.DOCUMENT, definitions };
}

function extendSchemaWithClient(
  sourceName: string,
  schema: GraphQLSchema,
  clientDocument: DocumentNode,
  validation: SdlBridgeConfig["validation"],
  configDir: string,
): { schema: GraphQLSchema; diagnostics: Diagnostic[] } {
  try {
    return {
      schema: extendSchema(
        schema,
        adaptClientDocumentToSchema(schema, clientDocument),
      ),
      diagnostics: [],
    };
  } catch (error) {
    const configured = validation?.clientSchema ?? "<validation.clientSchema>";
    const displayPath = isInlineClientSdl(configured)
      ? undefined
      : toDisplayPath(configDir, path.resolve(configDir, configured));
    return {
      schema,
      diagnostics: [
        {
          code: "SDL_INVALID",
          severity: "error",
          message: `Invalid client schema${displayPath === undefined ? "" : ` ${displayPath}`}: ${errorMessage(error)}`,
          source: sourceName,
          ...(displayPath === undefined ? {} : { file: displayPath }),
          hint: "Client schemas may add types or use `extend type` for existing types.",
        },
      ],
    };
  }
}

function duplicateNameDiagnostics(
  sourceName: string,
  occurrences: readonly NameOccurrence[],
  policy: ValidationPolicy,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seen = new Map<string, Map<string, NameOccurrence>>();

  for (const occurrence of occurrences) {
    if (
      occurrence.kind === "operation" &&
      policy.uniqueOperationNames === "off"
    ) {
      continue;
    }
    const byName = seen.get(occurrence.kind) ?? new Map<string, NameOccurrence>();
    seen.set(occurrence.kind, byName);
    const previous = byName.get(occurrence.name);
    if (previous === undefined) {
      byName.set(occurrence.name, occurrence);
      continue;
    }
    const severity =
      occurrence.kind === "operation" && policy.uniqueOperationNames === "warn"
        ? policySeverity("warn", policy.failOnWarnings)
        : "error";
    diagnostics.push({
      code:
        occurrence.kind === "operation"
          ? "DUPLICATE_OPERATION"
          : "DUPLICATE_FRAGMENT",
      severity,
      message:
        `Duplicate ${occurrence.kind} name "${occurrence.name}" (also defined at ` +
        `${previous.file}:${previous.line}:${previous.column}).`,
      source: sourceName,
      file: occurrence.file,
      line: occurrence.line,
      column: occurrence.column,
    });
  }

  return diagnostics;
}

function locationInBody(
  template: PluckedTemplate,
  body: string,
  index: number,
): { line: number; column: number } {
  const lines = body.slice(0, index).split(/\r\n|\n|\r/);
  const line = lines.length;
  const column = (lines[lines.length - 1]?.length ?? 0) + 1;
  return mapRelative(template, line, column);
}

/**
 * Mask GraphQL comments and string literals while preserving every offset.
 * Raw scans for names and spreads must not match text inside either.
 */
function maskGraphQLCommentsAndStrings(body: string): string {
  const characters = body.split("");
  const blank = (index: number): void => {
    const character = body[index];
    if (character !== "\n" && character !== "\r") {
      characters[index] = " ";
    }
  };

  let index = 0;
  while (index < body.length) {
    const character = body[index];
    if (character === "#") {
      while (
        index < body.length &&
        body[index] !== "\n" &&
        body[index] !== "\r"
      ) {
        blank(index);
        index += 1;
      }
      continue;
    }
    if (character !== '"') {
      index += 1;
      continue;
    }
    if (body.startsWith('"""', index)) {
      blank(index);
      blank(index + 1);
      blank(index + 2);
      index += 3;
      while (index < body.length) {
        if (body.startsWith('"""', index)) {
          blank(index);
          blank(index + 1);
          blank(index + 2);
          index += 3;
          break;
        }
        blank(index);
        index += 1;
      }
      continue;
    }
    blank(index);
    index += 1;
    while (index < body.length) {
      if (body[index] === "\\") {
        blank(index);
        if (index + 1 < body.length) {
          blank(index + 1);
        }
        index += 2;
        continue;
      }
      const current = body[index];
      blank(index);
      index += 1;
      if (current === '"' || current === "\n" || current === "\r") {
        break;
      }
    }
  }
  return characters.join("");
}

function maskInsideBraces(maskedBody: string): string {
  const out = [...maskedBody];
  let depth = 0;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0 && ch !== "\r" && ch !== "\n") {
      out[i] = " ";
    }
  }
  return out.join("");
}

function rawNameOccurrences(template: PluckedTemplate): NameOccurrence[] {
  const occurrences: NameOccurrence[] = [];
  const body = maskInsideBraces(maskGraphQLCommentsAndStrings(template.body));
  const patterns: Array<{
    kind: "operation" | "fragment";
    pattern: RegExp;
    nameGroup: number;
  }> = [
    {
      kind: "operation",
      pattern: /\b(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)\b/g,
      nameGroup: 1,
    },
    {
      kind: "fragment",
      pattern: /\bfragment\s+([_A-Za-z][_0-9A-Za-z]*)\b/g,
      nameGroup: 1,
    },
  ];
  for (const { kind, pattern, nameGroup } of patterns) {
    for (const match of body.matchAll(pattern)) {
      const name = match[nameGroup];
      if (name === undefined || match.index === undefined) {
        continue;
      }
      const offset = match[0].indexOf(name);
      const location = locationInBody(
        template,
        template.body,
        match.index + (offset < 0 ? 0 : offset),
      );
      occurrences.push({
        kind,
        name,
        file: template.displayFile,
        line: location.line,
        column: location.column,
      });
    }
  }
  return occurrences;
}

function parsedNameOccurrences(
  document: ParsedDocument,
): NameOccurrence[] {
  const occurrences: NameOccurrence[] = [];
  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      const operation = definition as OperationDefinitionNode;
      if (operation.name === undefined) {
        continue;
      }
      const location = locationForNode(document.template, operation.name);
      occurrences.push({
        kind: "operation",
        name: operation.name.value,
        file: document.template.displayFile,
        line: location?.line ?? document.template.line,
        column: location?.column ?? document.template.column,
      });
      continue;
    }
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      const fragment = definition as FragmentDefinitionNode;
      const location = locationForNode(document.template, fragment.name);
      occurrences.push({
        kind: "fragment",
        name: fragment.name.value,
        file: document.template.displayFile,
        line: location?.line ?? document.template.line,
        column: location?.column ?? document.template.column,
      });
    }
  }
  return occurrences;
}

function collectFragmentDefinitions(
  documents: readonly ParsedDocument[],
): Map<string, FragmentEntry> {
  const fragments = new Map<string, FragmentEntry>();
  for (const document of documents) {
    for (const definition of document.definitions) {
      if (definition.kind !== Kind.FRAGMENT_DEFINITION) {
        continue;
      }
      const fragment = definition as FragmentDefinitionNode;
      if (!fragments.has(fragment.name.value)) {
        fragments.set(fragment.name.value, {
          definition: fragment,
          template: document.template,
        });
      }
    }
  }
  return fragments;
}

function spreadNames(node: DefinitionNode): Set<string> {
  const names = new Set<string>();
  visit(node, {
    FragmentSpread(spread) {
      names.add(spread.name.value);
    },
  });
  return names;
}

/** Fragment names spread anywhere in a template that cannot be parsed. */
function rawSpreadNames(template: PluckedTemplate): string[] {
  const body = maskGraphQLCommentsAndStrings(template.body);
  return Array.from(
    body.matchAll(/\.\.\.\s*(?!on\b)([_A-Za-z][_0-9A-Za-z]*)/g),
    (match) => match[1] ?? "",
  );
}

/**
 * Names of the fragments that an operation reaches, directly or through other
 * fragments. Every spread in a dynamic template counts as reached, because its
 * operations cannot be parsed.
 */
function reachableFragmentNames(
  templates: readonly PluckedTemplate[],
  documents: readonly ParsedDocument[],
  fragments: ReadonlyMap<string, FragmentEntry>,
): Set<string> {
  const reached = new Set<string>();
  const queue = templates
    .filter((template) => template.dynamic)
    .flatMap(rawSpreadNames);
  for (const document of documents) {
    for (const definition of document.definitions) {
      if (definition.kind === Kind.OPERATION_DEFINITION) {
        queue.push(...spreadNames(definition));
      }
    }
  }
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (reached.has(name)) {
      continue;
    }
    reached.add(name);
    const entry = fragments.get(name);
    if (entry !== undefined) {
      queue.push(...spreadNames(entry.definition));
    }
  }
  return reached;
}

function documentWithTransitiveFragments(
  definitions: readonly DefinitionNode[],
  fragments: ReadonlyMap<string, FragmentEntry>,
): DocumentNode {
  const included = new Map<string, FragmentDefinitionNode>();
  const ownNames = new Set<string>();
  for (const definition of definitions) {
    if (definition.kind !== Kind.FRAGMENT_DEFINITION) {
      continue;
    }
    const fragment = definition as FragmentDefinitionNode;
    ownNames.add(fragment.name.value);
    included.set(fragment.name.value, fragment);
  }

  const queue: DefinitionNode[] = [...definitions];
  while (queue.length > 0) {
    const definition = queue.pop();
    if (definition === undefined) {
      break;
    }
    for (const name of spreadNames(definition)) {
      if (included.has(name)) {
        continue;
      }
      const entry = fragments.get(name);
      if (entry === undefined) {
        continue;
      }
      included.set(name, entry.definition);
      queue.push(entry.definition);
    }
  }

  const extra = [...included.values()].filter(
    (fragment) => !ownNames.has(fragment.name.value),
  );
  return {
    kind: Kind.DOCUMENT,
    definitions: [...definitions, ...extra],
  };
}

function clientDirectiveName(
  node: { directives?: readonly { name: { value: string } }[] },
  clientDirectives: ReadonlySet<string>,
): string | undefined {
  for (const directive of node.directives ?? []) {
    if (clientDirectives.has(directive.name.value)) {
      return directive.name.value;
    }
  }
  return undefined;
}

type ClientOnlyNode = FieldNode | InlineFragmentNode | FragmentDefinitionNode;

/** Nodes left out of validation, with what to report about each. */
type SkippedClientNodes = ReadonlyMap<
  ClientOnlyNode,
  { message: string; template: PluckedTemplate }
>;

function ensureNonEmptySelectionSets(document: DocumentNode): DocumentNode {
  return visit(document, {
    SelectionSet(node: SelectionSetNode) {
      if (node.selections.length > 0) {
        return undefined;
      }
      return {
        ...node,
        selections: [
          {
            kind: Kind.FIELD,
            name: { kind: Kind.NAME, value: "__typename" },
          },
        ],
      };
    },
  }) as DocumentNode;
}

/**
 * Find the nodes that only exist on the client: what a client directive covers
 * and neither the server nor the client schema defines.
 *
 * A directive on a fragment covers the fields selected directly in it. A named
 * fragment is covered when all of its spreads in the source are, since any other
 * spread sends its fields to the server.
 */
function findSkippedClientNodes(
  schema: GraphQLSchema,
  documents: readonly ParsedDocument[],
  clientDirectives: ReadonlySet<string>,
): SkippedClientNodes {
  const coveredFragments = new Map<string, string>();
  // Covering a fragment can cover the fragments spread in it, so repeat until
  // nothing changes.
  for (;;) {
    const skipped = new Map<
      ClientOnlyNode,
      { message: string; template: PluckedTemplate }
    >();
    const spreads = new Map<string, string | undefined>();
    const recordSpread = (name: string, directive: string | undefined): void => {
      if (!spreads.has(name) || directive === undefined) {
        spreads.set(name, directive);
      }
    };
    let template: PluckedTemplate;
    const skip = (node: ClientOnlyNode, directive: string, subject: string): false => {
      skipped.set(node, {
        message:
          `${subject} @${directive} but is not defined in the server or client ` +
          "schema; skipping validation of its subtree.",
        template,
      });
      visit(node, {
        FragmentSpread(spread) {
          recordSpread(spread.name.value, directive);
        },
      });
      return false;
    };
    const isUndefinedType = (name: string | undefined): name is string =>
      name !== undefined && schema.getType(name) === undefined;

    const typeInfo = new TypeInfo(schema);
    // The directive that covers the selections of each enclosing node.
    const covering: Array<string | undefined> = [];
    const leave = (): void => {
      covering.pop();
    };
    const visitor = visitWithTypeInfo(typeInfo, {
      FragmentDefinition: {
        enter(node) {
          const directive = coveredFragments.get(node.name.value);
          const typeName = node.typeCondition.name.value;
          if (directive !== undefined && isUndefinedType(typeName)) {
            return skip(node, directive, `Type "${typeName}" of a fragment is used with`);
          }
          covering.push(directive);
        },
        leave,
      },
      InlineFragment: {
        enter(node) {
          const directive =
            clientDirectiveName(node, clientDirectives) ?? covering.at(-1);
          const typeName = node.typeCondition?.name.value;
          if (directive !== undefined && isUndefinedType(typeName)) {
            return skip(node, directive, `Type "${typeName}" of a fragment is used with`);
          }
          covering.push(directive);
        },
        leave,
      },
      Field: {
        enter(node) {
          const own = clientDirectiveName(node, clientDirectives);
          const directive = own ?? covering.at(-1);
          if (directive !== undefined && typeInfo.getFieldDef() === undefined) {
            const relation =
              own === undefined ? "is in a fragment used with" : "is annotated with";
            return skip(node, directive, `Field "${node.name.value}" ${relation}`);
          }
          covering.push(undefined);
        },
        leave,
      },
      FragmentSpread(node) {
        recordSpread(
          node.name.value,
          clientDirectiveName(node, clientDirectives) ?? covering.at(-1),
        );
      },
    });
    for (const document of documents) {
      template = document.template;
      for (const definition of document.definitions) {
        visit(definition, visitor);
      }
    }

    const previousSize = coveredFragments.size;
    for (const [name, directive] of spreads) {
      if (directive !== undefined && !coveredFragments.has(name)) {
        coveredFragments.set(name, directive);
      }
    }
    if (coveredFragments.size === previousSize) {
      return skipped;
    }
  }
}

/** Remove client directives and client-only nodes before server validation. */
function withoutClientNodes(
  document: DocumentNode,
  skipped: SkippedClientNodes,
  clientDirectives: ReadonlySet<string>,
): DocumentNode {
  if (clientDirectives.size === 0) {
    return document;
  }

  const removedFragments = new Set<string>();
  for (const node of skipped.keys()) {
    if (node.kind === Kind.FRAGMENT_DEFINITION) {
      removedFragments.add(node.name.value);
    }
  }
  const clientOnlyVars = new Set<string>();
  const remove = (node: ASTNode): null => {
    visit(node, {
      Variable(v) {
        clientOnlyVars.add(v.name.value);
      },
    });
    return null;
  };
  const removeSkipped = (node: ClientOnlyNode): null | undefined =>
    skipped.has(node) ? remove(node) : undefined;

  let cleaned = visit(document, {
    Directive(node) {
      return clientDirectives.has(node.name.value) ? remove(node) : undefined;
    },
    Field: removeSkipped,
    InlineFragment: removeSkipped,
    FragmentDefinition: removeSkipped,
    FragmentSpread(node) {
      return removedFragments.has(node.name.value) ? remove(node) : undefined;
    },
  }) as DocumentNode;

  if (clientOnlyVars.size > 0) {
    const stillUsedVars = new Set<string>();
    visit(cleaned, {
      VariableDefinition() {
        return false;
      },
      Variable(v) {
        stillUsedVars.add(v.name.value);
      },
    });
    cleaned = visit(cleaned, {
      VariableDefinition(def) {
        const name = def.variable.name.value;
        if (clientOnlyVars.has(name) && !stillUsedVars.has(name)) {
          return null;
        }
      },
    }) as DocumentNode;
  }

  return ensureNonEmptySelectionSets(cleaned);
}

function templateForNode(
  bySource: ReadonlyMap<Source, PluckedTemplate>,
  node: { loc?: { source?: Source } | null } | null | undefined,
  fallback: PluckedTemplate,
): PluckedTemplate {
  const source = node?.loc?.source;
  if (source === undefined) {
    return fallback;
  }
  return bySource.get(source) ?? fallback;
}

function validationErrorDiagnostics(
  sourceName: string,
  error: GraphQLError,
  fallbackTemplate: PluckedTemplate,
  bySource: ReadonlyMap<Source, PluckedTemplate>,
  severity: DiagnosticSeverity,
): Diagnostic[] {
  const source = error.source ?? error.nodes?.[0]?.loc?.source;
  const template =
    source === undefined ? fallbackTemplate : bySource.get(source) ?? fallbackTemplate;
  const relative = error.locations?.[0];
  const token = error.nodes?.[0]?.loc?.startToken;
  const location =
    relative !== undefined
      ? mapRelative(template, relative.line, relative.column)
      : token === undefined
        ? undefined
        : mapRelative(template, token.line, token.column);

  return [
    {
      code: "INVALID_OPERATION",
      severity,
      message: error.message,
      source: sourceName,
      file: template.displayFile,
      ...(location === undefined
        ? {}
        : { line: location.line, column: location.column }),
    },
  ];
}

function validationDiagnostics(
  sourceName: string,
  schema: GraphQLSchema,
  documents: readonly ParsedDocument[],
  policy: ValidationPolicy,
): Diagnostic[] {
  const bySource = new Map<Source, PluckedTemplate>();
  for (const document of documents) {
    bySource.set(document.source, document.template);
  }
  const fragments = collectFragmentDefinitions(documents);

  // Duplicate names and unused fragments are handled by our own
  // source-wide passes so they can include dynamic templates and remain
  // configurable.
  const rules = specifiedRules.filter(
    (rule) =>
      rule !== UniqueOperationNamesRule &&
      rule !== UniqueFragmentNamesRule &&
      rule !== NoUnusedFragmentsRule &&
      rule !== LoneAnonymousOperationRule,
  );

  const diagnostics: Diagnostic[] = [];
  const skipped = findSkippedClientNodes(
    schema,
    documents,
    policy.clientDirectives,
  );
  for (const [node, { message, template }] of skipped) {
    const location = locationForNode(template, node);
    diagnostics.push({
      code: "CLIENT_DIRECTIVE_FIELD",
      severity: policySeverity("warn", policy.failOnWarnings),
      message,
      source: sourceName,
      file: template.displayFile,
      ...(location === undefined
        ? {}
        : { line: location.line, column: location.column }),
    });
  }
  for (const document of documents) {
    const combined = documentWithTransitiveFragments(
      document.definitions,
      fragments,
    );
    const prepared = withoutClientNodes(
      combined,
      skipped,
      policy.clientDirectives,
    );

    const operations = prepared.definitions.filter(
      (definition): definition is OperationDefinitionNode =>
        definition.kind === Kind.OPERATION_DEFINITION,
    );
    if (policy.requireNamedOperations) {
      for (const operation of operations) {
        if (operation.name !== undefined) {
          continue;
        }
        const template = templateForNode(bySource, operation, document.template);
        const location = locationForNode(template, operation);
        diagnostics.push({
          code: "INVALID_OPERATION",
          severity: "error",
          message:
            "Anonymous operations are not allowed because " +
            "validation.requireNamedOperations is enabled. " +
            'Give the operation a name (for example, "query MyQuery { ... }").',
          source: sourceName,
          file: template.displayFile,
          ...(location === undefined
            ? {}
            : { line: location.line, column: location.column }),
        });
      }
    } else if (policy.loneAnonymousOperation !== "off") {
      const severity = policySeverity(
        policy.loneAnonymousOperation,
        policy.failOnWarnings,
      );
      for (const error of validateGraphQL(schema, prepared, [
        LoneAnonymousOperationRule,
      ])) {
        diagnostics.push(
          ...validationErrorDiagnostics(
            sourceName,
            error,
            document.template,
            bySource,
            severity,
          ),
        );
      }
    }

    for (const error of validateGraphQL(schema, prepared, rules)) {
      diagnostics.push(
        ...validationErrorDiagnostics(
          sourceName,
          error,
          document.template,
          bySource,
          "error",
        ),
      );
    }
  }

  return dedupeDiagnostics(diagnostics);
}

function unusedFragmentDiagnostics(
  sourceName: string,
  templates: readonly PluckedTemplate[],
  documents: readonly ParsedDocument[],
  policy: ValidationPolicy,
): Diagnostic[] {
  if (policy.noUnusedFragments === "off") {
    return [];
  }
  const fragments = collectFragmentDefinitions(documents);
  const reached = reachableFragmentNames(templates, documents, fragments);
  const severity = policySeverity(
    policy.noUnusedFragments,
    policy.failOnWarnings,
  );
  const diagnostics: Diagnostic[] = [];
  for (const [name, entry] of fragments) {
    if (reached.has(name)) {
      continue;
    }
    const location = locationForNode(entry.template, entry.definition.name);
    diagnostics.push({
      code: "INVALID_OPERATION",
      severity,
      message: `Fragment "${name}" is never used.`,
      source: sourceName,
      file: entry.template.displayFile,
      ...(location === undefined
        ? {}
        : { line: location.line, column: location.column }),
    });
  }
  return diagnostics;
}

function rawAnonymousOperationDiagnostics(
  sourceName: string,
  templates: readonly PluckedTemplate[],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const pattern = /\b(?:query|mutation|subscription)\s*[({]/g;
  for (const template of templates) {
    const body = maskInsideBraces(maskGraphQLCommentsAndStrings(template.body));
    for (const match of body.matchAll(pattern)) {
      if (match.index === undefined) {
        continue;
      }
      const location = locationInBody(template, template.body, match.index);
      diagnostics.push({
        code: "INVALID_OPERATION",
        severity: "error",
        message:
          "Anonymous operations are not allowed because " +
          "validation.requireNamedOperations is enabled. " +
          'Give the operation a name (for example, "query MyQuery { ... }").',
        source: sourceName,
        file: template.displayFile,
        line: location.line,
        column: location.column,
      });
    }
  }
  return diagnostics;
}

/**
 * Generated files that only the lockfile identifies. Offline validation never
 * loads a codegen configFile, so all artifacts of such sources count.
 */
async function recordedGeneratedFiles(
  config: SdlBridgeConfig,
  configDir: string,
): Promise<string[]> {
  let lockfile: Lockfile;
  try {
    lockfile = await readLockfile(
      path.resolve(configDir, config.lockfile ?? DEFAULT_LOCKFILE_NAME),
    );
  } catch {
    return []; // `check` reports an invalid lockfile.
  }
  const sources = Object.entries(config.sources);
  return recordedOutputs(
    lockfile,
    sources.map(([sourceName]) => sourceName),
    collectGeneratedOutputs(
      sources.map(([, sourceConfig]) => ({ sourceConfig })),
      configDir,
    ),
    configDir,
    new Set(
      sources
        .filter(([, { outputs }]) => outputs.codegen?.configFile !== undefined)
        .map(([sourceName]) => sourceName),
    ),
  );
}

async function validateSource(
  sourceName: string,
  sourceConfig: SourceConfig,
  configDir: string,
  validation: SdlBridgeConfig["validation"],
  sources: SdlBridgeConfig["sources"],
  recorded: readonly string[],
): Promise<SourceReport> {
  const diagnostics: Diagnostic[] = [];
  const sdlPath = resolveSdlPath(sourceName, sourceConfig, configDir);
  const sdlDisplayPath = toDisplayPath(configDir, sdlPath);

  let sdlBytes: Buffer | null;
  try {
    sdlBytes = await readFileIfExists(sdlPath);
  } catch (error) {
    diagnostics.push({
      code: "RUNTIME_ERROR",
      severity: "error",
      message: `Failed to read local SDL ${sdlDisplayPath}: ${errorMessage(error)}`,
      source: sourceName,
      file: sdlDisplayPath,
    });
    return {
      source: sourceName,
      ok: false,
      sdlPath: sdlDisplayPath,
      documentCount: 0,
      diagnostics,
    };
  }

  if (sdlBytes === null) {
    diagnostics.push({
      code: "SDL_MISSING",
      severity: "error",
      message: `Local SDL not found: ${sdlDisplayPath}.`,
      source: sourceName,
      file: sdlDisplayPath,
      hint: `Run: npx sdl-bridge sync --source ${sourceName}`,
    });
    return {
      source: sourceName,
      ok: false,
      sdlPath: sdlDisplayPath,
      documentCount: 0,
      diagnostics,
    };
  }

  let schema: GraphQLSchema;
  try {
    schema = buildSchema(new Source(sdlBytes.toString("utf8"), sdlDisplayPath));
  } catch (error) {
    diagnostics.push(...schemaDiagnostics(sourceName, sdlDisplayPath, error));
    return {
      source: sourceName,
      ok: false,
      sdlPath: sdlDisplayPath,
      documentCount: 0,
      diagnostics,
    };
  }

  const policy: ValidationPolicy = {
    noUnusedFragments: resolveValidationPolicy(
      validation?.rules?.noUnusedFragments,
      DEFAULT_VALIDATION_RULES.noUnusedFragments,
    ),
    loneAnonymousOperation: resolveValidationPolicy(
      validation?.rules?.loneAnonymousOperation,
      DEFAULT_VALIDATION_RULES.loneAnonymousOperation,
    ),
    uniqueOperationNames: resolveValidationPolicy(
      validation?.rules?.uniqueOperationNames,
      DEFAULT_VALIDATION_RULES.uniqueOperationNames,
    ),
    requireNamedOperations: validation?.requireNamedOperations ?? false,
    clientDirectives: new Set(validation?.clientDirectives ?? ["client"]),
    failOnWarnings: validation?.failOnWarnings ?? false,
  };

  const clientSchema = await loadClientSchema(sourceName, validation, configDir);
  if (clientSchema.diagnostics.length > 0) {
    diagnostics.push(...clientSchema.diagnostics);
    return {
      source: sourceName,
      ok: false,
      sdlPath: sdlDisplayPath,
      documentCount: 0,
      diagnostics,
    };
  }
  if (clientSchema.document !== null) {
    const extended = extendSchemaWithClient(
      sourceName,
      schema,
      clientSchema.document,
      validation,
      configDir,
    );
    diagnostics.push(...extended.diagnostics);
    if (extended.diagnostics.length > 0) {
      return {
        source: sourceName,
        ok: false,
        sdlPath: sdlDisplayPath,
        documentCount: 0,
        diagnostics,
      };
    }
    schema = extended.schema;
  }

  const excludePaths: string[] = [...recorded];
  if (
    validation?.clientSchema !== undefined &&
    !isInlineClientSdl(validation.clientSchema)
  ) {
    excludePaths.push(path.resolve(configDir, validation.clientSchema));
  }

  const plucked = await pluckDocuments(sourceName, sourceConfig, {
    configDir,
    excludePaths,
    siblingSources: Object.values(sources),
    ...(validation?.tagNames === undefined
      ? {}
      : { tagNames: validation.tagNames }),
    ...(validation?.failOnWarnings === undefined
      ? {}
      : { failOnWarnings: validation.failOnWarnings }),
    ...(validation?.fragmentAliases === undefined
      ? {}
      : { fragmentAliases: validation.fragmentAliases }),
  });

  diagnostics.push(
    ...plucked.diagnostics.map((diagnostic) =>
      pluckDiagnosticToDiagnostic(sourceName, diagnostic),
    ),
  );

  const documents: ParsedDocument[] = [];
  const occurrences: NameOccurrence[] = [];
  let hasSyntaxErrors = false;
  for (const template of plucked.templates) {
    // A template with an unresolvable interpolation cannot be parsed as a
    // complete operation without inventing tokens. It still gets the dynamic
    // interpolation diagnostic, but it is excluded from schema validation.
    if (template.dynamic) {
      occurrences.push(...rawNameOccurrences(template));
      continue;
    }
    const source = new Source(
      template.body,
      `${template.displayFile}#L${template.line}:C${template.column}`,
    );
    try {
      const document = parse(source);
      const parsed: ParsedDocument = {
        source,
        template,
        definitions: document.definitions,
      };
      documents.push(parsed);
      occurrences.push(...parsedNameOccurrences(parsed));
    } catch (error) {
      hasSyntaxErrors = true;
      const syntaxError = error instanceof GraphQLError ? error : undefined;
      const relative = syntaxError?.locations?.[0];
      const location =
        relative === undefined
          ? { line: template.line, column: template.column }
          : mapRelative(template, relative.line, relative.column);
      diagnostics.push({
        code: "SYNTAX_ERROR",
        severity: "error",
        message: `GraphQL syntax error in ${template.displayFile}: ${
          syntaxError?.message ?? errorMessage(error)
        }`,
        source: sourceName,
        file: template.displayFile,
        line: location.line,
        column: location.column,
      });
    }
  }

  if (policy.requireNamedOperations) {
    diagnostics.push(
      ...rawAnonymousOperationDiagnostics(
        sourceName,
        plucked.templates.filter((template) => template.dynamic),
      ),
    );
  }

  // A syntax error already fails the source; validating the remaining blocks
  // would only add cascading UnknownFragment diagnostics.
  if (!hasSyntaxErrors) {
    diagnostics.push(...duplicateNameDiagnostics(sourceName, occurrences, policy));
    diagnostics.push(
      ...validationDiagnostics(sourceName, schema, documents, policy),
    );
    diagnostics.push(
      ...unusedFragmentDiagnostics(
        sourceName,
        plucked.templates,
        documents,
        policy,
      ),
    );
  }

  const exitCode = computeExitCode(diagnostics);
  return {
    source: sourceName,
    ok: exitCode === 0,
    sdlPath: sdlDisplayPath,
    documentCount: plucked.templates.length,
    diagnostics,
  };
}

/**
 * Always-on offline validation: load each source's local SDL, extract operations
 * with exact host coordinates, merge fragments per source, and validate.
 */
export async function validate(
  config: SdlBridgeConfig,
  options: ValidateOptions = {},
): Promise<ValidationReport> {
  const configDir = path.resolve(options.configDir ?? process.cwd());
  try {
    validateConfig(config, options.configPath ?? "<config>", configDir);
  } catch (error) {
    return failureReport(errorMessage(error), { code: "CONFIG_ERROR" });
  }

  let selected: Array<[string, SourceConfig]>;
  try {
    selected = selectSources(config, options.sourceNames);
  } catch (error) {
    return failureReport(errorMessage(error), { code: "CONFIG_ERROR" });
  }

  const recorded = await recordedGeneratedFiles(config, configDir);
  const sources: Record<string, SourceReport> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [sourceName, sourceConfig] of selected) {
    let report: SourceReport;
    try {
      report = await validateSource(
        sourceName,
        sourceConfig,
        configDir,
        config.validation,
        config.sources,
        recorded,
      );
    } catch (error) {
      report = {
        source: sourceName,
        ok: false,
        documentCount: 0,
        diagnostics: [
          {
            code: "RUNTIME_ERROR",
            severity: "error",
            message: `Offline validation failed for source "${sourceName}": ${errorMessage(error)}`,
            source: sourceName,
          },
        ],
      };
    }
    sources[sourceName] = report;
    diagnostics.push(...report.diagnostics);
  }

  const exitCode = computeExitCode(diagnostics);
  return {
    ok: exitCode === 0,
    exitCode,
    sources,
    diagnostics,
  };
}
