import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { atomicWriteFile } from "../atomic-fs.js";
import type { CodegenOutputConfig, SourceConfig } from "../config.js";
import { PipelineError } from "../errors.js";
import { hashArtifactText } from "../hash.js";
import { toPosixRelative } from "../lockfile.js";
import type { Logger } from "../logger.js";
import { isInlineClientSdl } from "../validator/client-schema.js";

/** A single file emitted by `@graphql-codegen/cli` when writing is disabled. */
export interface CodegenEmittedFile {
  filename: string;
  content: string;
}

/** Minimal structural view of the `@graphql-codegen/cli` programmatic API. */
export interface CodegenCliModule {
  generate: (
    config: Record<string, unknown>,
    saveToFile?: boolean,
  ) => Promise<readonly CodegenEmittedFile[] | void>;
  loadCodegenConfig?: (options: {
    configFilePath: string;
  }) => Promise<{
    filepath: string;
    config: Record<string, unknown>;
    isEmpty?: boolean;
  } | null>;
}

export type CodegenModuleImporter = () => Promise<CodegenCliModule>;

export interface CodegenDependencies {
  /** Override the lazy dynamic import, primarily for tests/simulated absence. */
  importCodegen?: CodegenModuleImporter;
  /** Override the atomic writer, primarily for tests. */
  writeFile?: (
    filePath: string,
    data: string | Uint8Array | ArrayBuffer,
  ) => Promise<void>;
}

export interface CodegenRunOptions {
  sourceName: string;
  /** Directory config-relative paths resolve against. */
  configDir: string;
  config: CodegenOutputConfig;
  /** Absolute path to the resolved/canonical SDL snapshot. */
  schemaPath: string;
  /** Inline SDL or client-schema path (absolute or config-relative) merged into the codegen schema. */
  clientSchema?: string;
  /** Source document globs, injected for inline (non-configFile) generation. */
  documents?: string[];
  /** Negated globs appended to the documents, hiding generated files. */
  excludeDocuments?: readonly string[];
  logger?: Logger;
  dependencies?: CodegenDependencies;
}

export interface CodegenGeneratedFile {
  /** Absolute destination path. */
  path: string;
  /** POSIX path relative to the config directory (lockfile key). */
  relativePath: string;
  /** Lowercase SHA-256 of the LF-normalized UTF-8 content. */
  hash: string;
  /** Exact content emitted by codegen (written only by `runCodegen`). */
  content: string;
}

export interface CodegenArtifact {
  /** Absolute path that was written. */
  path: string;
  /** POSIX path relative to the config directory (lockfile key). */
  relativePath: string;
  /** Lowercase SHA-256 of the written UTF-8 content (LF-normalized). */
  hash: string;
}

const CODEGEN_PACKAGE = "@graphql-codegen/cli";
const CODEGEN_INSTALL_HINT = `npm i -D ${CODEGEN_PACKAGE}`;

/** Lazily import the optional codegen peer dependency (never at module load). */
async function importCodegenCli(): Promise<CodegenCliModule> {
  const moduleName = CODEGEN_PACKAGE;
  return (await import(moduleName)) as CodegenCliModule;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when a dynamic import failed because the package is not installed. */
function isMissingCodegenModule(error: unknown): boolean {
  const message = errorMessage(error);
  if (!message.includes(CODEGEN_PACKAGE)) {
    return false;
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return (
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    /cannot find (?:package|module)/i.test(message)
  );
}

function resolveOutputPath(workingDir: string, filename: string): string {
  return path.isAbsolute(filename)
    ? path.resolve(filename)
    : path.resolve(workingDir, filename);
}

async function loadCodegenCli(
  sourceLabel: string,
  dependencies: CodegenDependencies,
): Promise<CodegenCliModule> {
  try {
    return await (dependencies.importCodegen ?? importCodegenCli)();
  } catch (error) {
    if (isMissingCodegenModule(error)) {
      throw new PipelineError(
        `${sourceLabel} outputs.codegen requires "${CODEGEN_PACKAGE}", which is not installed. Install it with: ${CODEGEN_INSTALL_HINT}`,
        { cause: error },
      );
    }
    throw new PipelineError(
      `${sourceLabel} failed to load "${CODEGEN_PACKAGE}": ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

async function loadConfigFile(
  cli: CodegenCliModule,
  configFile: string,
  sourceLabel: string,
): Promise<Record<string, unknown>> {
  if (typeof cli.loadCodegenConfig !== "function") {
    throw new PipelineError(
      `${sourceLabel} loaded "${CODEGEN_PACKAGE}" but it does not export loadCodegenConfig(); update the package or use inline generates`,
    );
  }
  let loaded: Awaited<ReturnType<typeof cli.loadCodegenConfig>>;
  try {
    loaded = await cli.loadCodegenConfig({ configFilePath: configFile });
  } catch (error) {
    throw new PipelineError(
      `${sourceLabel} failed to load codegen config ${configFile}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (loaded === null || loaded.isEmpty === true) {
    throw new PipelineError(
      `${sourceLabel} codegen config ${configFile} is missing or empty`,
    );
  }
  return loaded.config;
}

/** Apply the source's `outputs.codegen` on top of its configFile contents. */
function mergeCodegenConfig(
  fileConfig: Record<string, unknown> | undefined,
  codegen: CodegenOutputConfig,
  documents: readonly string[] | undefined,
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...fileConfig };
  if (codegen.generates !== undefined) {
    config.generates = codegen.generates;
  }
  // Inline generation has no config file to source document globs from, so use
  // the per-source documents. An explicit `options.documents` still wins below.
  if (fileConfig === undefined && documents !== undefined && documents.length > 0) {
    config.documents = documents;
  }
  return { ...config, ...(codegen.options ?? {}) };
}

function resolveWorkingDir(
  config: Record<string, unknown>,
  configDir: string,
  sourceLabel: string,
): string {
  if (config.cwd === undefined) {
    return configDir;
  }
  if (typeof config.cwd !== "string") {
    throw new PipelineError(
      `${sourceLabel} codegen cwd must be a string when provided`,
    );
  }
  return path.resolve(configDir, config.cwd);
}

/** The parts of a codegen config that decide which documents it reads. */
export interface CodegenDocuments {
  /** Absolute directory that globs and `generates` keys resolve against. */
  cwd: string;
  generates: Record<string, unknown>;
  /** Glob lists to expand separately: a negation applies to its own list. */
  patternGroups: string[][];
  /** Options graphql-codegen extracts operations from code files with. */
  pluckConfig: Record<string, unknown>;
  /** Documents go through custom loaders, so only whole files can be hashed. */
  customLoaders: boolean;
}

/** Latest parsed configFile per importer and path, keyed by its contents. */
const configFileCache = new WeakMap<
  CodegenModuleImporter,
  Map<string, { contents: string; config: Record<string, unknown> }>
>();

async function cachedConfigFile(
  configFile: string,
  dependencies: CodegenDependencies,
): Promise<Record<string, unknown>> {
  const importer = dependencies.importCodegen ?? importCodegenCli;
  const cache = configFileCache.get(importer) ?? new Map();
  configFileCache.set(importer, cache);
  const contents = await readFile(configFile, "utf8");
  const cached = cache.get(configFile);
  if (cached?.contents === contents) {
    return cached.config;
  }
  const cli = await loadCodegenCli("", dependencies);
  const config = await loadConfigFile(cli, configFile, "");
  cache.set(configFile, { contents, config });
  return config;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Work out which documents codegen reads for a source, without running it.
 * Returns null without an `outputs.codegen`. When the configFile cannot be
 * loaded this falls back to the source's own settings; generation reports the
 * actual error.
 */
export async function resolveCodegenDocuments(
  sourceConfig: SourceConfig,
  configDir: string,
  dependencies: CodegenDependencies = {},
): Promise<CodegenDocuments | null> {
  const codegen = sourceConfig.outputs.codegen;
  if (codegen === undefined) {
    return null;
  }
  let fileConfig: Record<string, unknown> | undefined;
  if (codegen.configFile !== undefined) {
    try {
      fileConfig = await cachedConfigFile(
        path.resolve(configDir, codegen.configFile),
        dependencies,
      );
    } catch {
      fileConfig = undefined;
    }
  }
  const config = mergeCodegenConfig(fileConfig, codegen, sourceConfig.documents);

  let customLoaders = config.loaders !== undefined;
  const patternsOf = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [value]).flatMap((entry) => {
      if (typeof entry === "string") {
        return [entry];
      }
      // `{ "glob": { loader: ... } }`
      const globs = Object.keys(asRecord(entry));
      customLoaders ||= globs.length > 0;
      return globs;
    });

  const generates = asRecord(config.generates);
  const patternGroups: string[][] = [];
  for (const key of ["documents", "externalDocuments"]) {
    const shared = patternsOf(config[key]);
    patternGroups.push(shared);
    for (const target of Object.values(generates)) {
      const own = patternsOf(asRecord(target)[key]);
      if (own.length > 0) {
        patternGroups.push([...shared, ...own]);
      }
    }
  }

  return {
    cwd: typeof config.cwd === "string" ? path.resolve(configDir, config.cwd) : configDir,
    generates,
    patternGroups: patternGroups.filter((group) => group.length > 0),
    pluckConfig: asRecord(
      asRecord(config.config).pluckConfig ??
        config.pluckConfig ?? { skipIndent: true },
    ),
    customLoaders,
  };
}

/**
 * Run `@graphql-codegen/cli` in memory (`generate(config, false)`) and return
 * every emitted file without touching the filesystem. The resolved SDL staging
 * path is always injected as `schema`; when `clientSchema` is set it is appended
 * as a second schema pointer. `configFile` contents are preserved apart from
 * that override.
 */
export async function generateCodegen(
  options: CodegenRunOptions,
): Promise<CodegenGeneratedFile[]> {
  const configDir = path.resolve(options.configDir);
  const schemaPath = path.resolve(options.schemaPath);
  const sourceLabel = `[${options.sourceName}]`;
  const dependencies = options.dependencies ?? {};

  const cli = await loadCodegenCli(sourceLabel, dependencies);

  if (typeof cli.generate !== "function") {
    throw new PipelineError(
      `${sourceLabel} loaded "${CODEGEN_PACKAGE}" but it does not export generate()`,
    );
  }

  const fileConfig =
    options.config.configFile === undefined
      ? undefined
      : await loadConfigFile(
          cli,
          path.resolve(configDir, options.config.configFile),
          sourceLabel,
        );
  const config = mergeCodegenConfig(fileConfig, options.config, options.documents);
  if (config.documents !== undefined && (options.excludeDocuments?.length ?? 0) > 0) {
    config.documents = [config.documents, options.excludeDocuments].flat();
  }

  // These cannot be overridden: codegen must run in memory against the staged
  // snapshot produced by this pipeline.
  const clientSchema =
    options.clientSchema === undefined
      ? undefined
      : isInlineClientSdl(options.clientSchema)
        ? options.clientSchema
        : path.resolve(configDir, options.clientSchema);
  config.schema =
    clientSchema === undefined ? schemaPath : [schemaPath, clientSchema];
  config.watch = false;

  const workingDir = resolveWorkingDir(config, configDir, sourceLabel);
  config.cwd = workingDir;

  let emitted: readonly CodegenEmittedFile[] | void;
  try {
    emitted = await cli.generate(config, false);
  } catch (error) {
    throw new PipelineError(
      `${sourceLabel} codegen failed: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  const generated: CodegenGeneratedFile[] = [];
  for (const file of emitted ?? []) {
    if (
      typeof file !== "object" ||
      file === null ||
      typeof file.filename !== "string" ||
      file.filename.length === 0
    ) {
      throw new PipelineError(
        `${sourceLabel} codegen returned an output without a filename`,
      );
    }
    if (typeof file.content !== "string") {
      throw new PipelineError(
        `${sourceLabel} codegen returned no string content for ${file.filename}`,
      );
    }
    // Match codegen's own behavior: empty outputs are not written.
    if (file.content.length === 0) {
      options.logger?.debug(
        `${sourceLabel} codegen emitted empty content for ${file.filename}; skipping`,
      );
      continue;
    }

    const absolutePath = resolveOutputPath(workingDir, file.filename);
    const relativePath = toPosixRelative(configDir, absolutePath);
    generated.push({
      path: absolutePath,
      relativePath,
      hash: hashArtifactText(file.content),
      content: file.content,
    });
  }

  return generated;
}

/**
 * Generate every codegen output in memory, then write each file atomically.
 * Artifact hashes are LF-normalized so Windows checkouts stay comparable.
 */
export async function runCodegen(
  options: CodegenRunOptions,
): Promise<CodegenArtifact[]> {
  const generated = await generateCodegen(options);
  const sourceLabel = `[${options.sourceName}]`;
  const writeFile = options.dependencies?.writeFile ?? atomicWriteFile;
  const artifacts: CodegenArtifact[] = [];

  for (const file of generated) {
    try {
      await writeFile(file.path, file.content);
    } catch (error) {
      throw new PipelineError(
        `${sourceLabel} failed to write codegen output ${file.path}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    options.logger?.debug(
      `${sourceLabel} wrote codegen output ${file.relativePath} (${file.hash.slice(0, 12)})`,
    );
    artifacts.push({
      path: file.path,
      relativePath: file.relativePath,
      hash: file.hash,
    });
  }

  return artifacts;
}
