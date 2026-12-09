import * as path from "node:path";
import {
  GraphQLError,
  Kind,
  Source,
  UniqueFragmentNamesRule,
  UniqueOperationNamesRule,
  buildSchema,
  parse,
  specifiedRules,
  validate as validateGraphQL,
  type DefinitionNode,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLSchema,
  type OperationDefinitionNode,
} from "graphql";
import { readFileIfExists } from "../atomic-fs.js";
import {
  validateConfig,
  type SdlBridgeConfig,
  type SourceConfig,
} from "../config.js";
import { ConfigError } from "../errors.js";
import { CACHE_DIRECTORY } from "../pipeline/runner.js";
import {
  computeExitCode,
  errorMessage,
  toDisplayPath,
  type Diagnostic,
  type DiagnosticCode,
  type SourceReport,
  type ValidationReport,
} from "./diagnostics.js";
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

function duplicateNameDiagnostics(
  sourceName: string,
  documents: readonly ParsedDocument[],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  const check = (
    nameOf: (definition: DefinitionNode) => string | undefined,
    code: "DUPLICATE_OPERATION" | "DUPLICATE_FRAGMENT",
    kind: string,
  ): void => {
    const seen = new Map<string, { file: string; line: number; column: number }>();
    for (const document of documents) {
      for (const definition of document.definitions) {
        const name = nameOf(definition);
        if (name === undefined) {
          continue;
        }
        const template = document.template;
        const location = locationForNode(
          template,
          "name" in definition ? definition.name : undefined,
        );
        const current = {
          file: template.displayFile,
          line: location?.line ?? template.line,
          column: location?.column ?? template.column,
        };
        const previous = seen.get(name);
        if (previous === undefined) {
          seen.set(name, current);
          continue;
        }
        diagnostics.push({
          code,
          severity: "error",
          message:
            `Duplicate ${kind} name "${name}" (also defined at ` +
            `${previous.file}:${previous.line}:${previous.column}).`,
          source: sourceName,
          file: current.file,
          line: current.line,
          column: current.column,
        });
      }
    }
  };

  check(
    (definition) =>
      definition.kind === Kind.OPERATION_DEFINITION
        ? (definition as OperationDefinitionNode).name?.value
        : undefined,
    "DUPLICATE_OPERATION",
    "operation",
  );
  check(
    (definition) =>
      definition.kind === Kind.FRAGMENT_DEFINITION
        ? (definition as FragmentDefinitionNode).name.value
        : undefined,
    "DUPLICATE_FRAGMENT",
    "fragment",
  );

  return diagnostics;
}

function validationDiagnostics(
  sourceName: string,
  schema: GraphQLSchema,
  documents: readonly ParsedDocument[],
): Diagnostic[] {
  const bySource = new Map<Source, PluckedTemplate>();
  for (const document of documents) {
    bySource.set(document.source, document.template);
  }

  const combined: DocumentNode = {
    kind: Kind.DOCUMENT,
    definitions: documents.flatMap((document) => document.definitions),
  };
  // Duplicate names are reported by duplicateNameDiagnostics with our stable
  // codes; keep every other specified rule (including NoUnusedFragmentsRule).
  const rules = specifiedRules.filter(
    (rule) =>
      rule !== UniqueOperationNamesRule && rule !== UniqueFragmentNamesRule,
  );

  const diagnostics: Diagnostic[] = [];
  for (const error of validateGraphQL(schema, combined, rules)) {
    const source = error.source ?? error.nodes?.[0]?.loc?.source;
    const template = source === undefined ? undefined : bySource.get(source);
    const relative = error.locations?.[0];
    const token = error.nodes?.[0]?.loc?.startToken;
    const location =
      template === undefined
        ? undefined
        : relative !== undefined
          ? mapRelative(template, relative.line, relative.column)
          : token === undefined
            ? undefined
            : mapRelative(template, token.line, token.column);

    diagnostics.push({
      code: "INVALID_OPERATION",
      severity: "error",
      message: error.message,
      source: sourceName,
      ...(template === undefined ? {} : { file: template.displayFile }),
      ...(location === undefined ? {} : { line: location.line, column: location.column }),
    });
  }
  return diagnostics;
}

async function validateSource(
  sourceName: string,
  sourceConfig: SourceConfig,
  configDir: string,
  validation: SdlBridgeConfig["validation"],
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

  const plucked = await pluckDocuments(sourceName, sourceConfig, {
    configDir,
    ...(validation?.tagNames === undefined
      ? {}
      : { tagNames: validation.tagNames }),
    ...(validation?.failOnWarnings === undefined
      ? {}
      : { failOnWarnings: validation.failOnWarnings }),
  });

  diagnostics.push(
    ...plucked.diagnostics.map((diagnostic) =>
      pluckDiagnosticToDiagnostic(sourceName, diagnostic),
    ),
  );

  const documents: ParsedDocument[] = [];
  let hasSyntaxErrors = false;
  for (const template of plucked.templates) {
    // A template with an unresolvable interpolation cannot be parsed as a
    // complete operation without inventing tokens. It still gets the dynamic
    // interpolation diagnostic, but it is excluded from schema validation.
    if (template.dynamic) {
      continue;
    }
    const source = new Source(
      template.body,
      `${template.displayFile}#L${template.line}:C${template.column}`,
    );
    try {
      const document = parse(source);
      documents.push({
        source,
        template,
        definitions: document.definitions,
      });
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

  // A syntax error already fails the source; validating the remaining blocks
  // would only add cascading UnknownFragment diagnostics.
  if (!hasSyntaxErrors) {
    diagnostics.push(...duplicateNameDiagnostics(sourceName, documents));
    diagnostics.push(...validationDiagnostics(sourceName, schema, documents));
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
    validateConfig(config, options.configPath ?? "<config>");
  } catch (error) {
    return failureReport(errorMessage(error), { code: "CONFIG_ERROR" });
  }

  let selected: Array<[string, SourceConfig]>;
  try {
    selected = selectSources(config, options.sourceNames);
  } catch (error) {
    return failureReport(errorMessage(error), { code: "CONFIG_ERROR" });
  }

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
