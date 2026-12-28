import { promises as fs } from "node:fs";
import * as path from "node:path";
import { gqlPluckFromCodeString } from "@graphql-tools/graphql-tag-pluck";
import type { SourceConfig } from "../config.js";
import { hashArtifactBytes, hashUtf8 } from "../hash.js";
import { resolveAgainstConfigDir } from "../lockfile.js";
import { isInlineClientSdl } from "../validator/client-schema.js";
import {
  collectGeneratedOutputs,
  discoverDocuments,
  exclusionGlobs,
  type DiscoveredFile,
  type GeneratedOutputs,
} from "../validator/discover.js";
import {
  resolveCodegenDocuments,
  type CodegenDependencies,
  type CodegenDocuments,
} from "./codegen.js";

export interface DocumentInput {
  /** POSIX path relative to the config directory. */
  path: string;
  /** Lowercase SHA-256 of the LF-normalized document content. */
  hash: string;
}

export interface InputsHashOptions {
  sourceConfig: SourceConfig;
  configDir: string;
  sdlHash: string;
  /** Inline SDL or absolute client-schema path. */
  clientSchema?: string;
  /** Extra absolute paths that must never count as document inputs. */
  ignorePaths?: readonly string[];
  /** Other configured sources, whose outputs are not inputs either. */
  siblingSources?: readonly SourceConfig[];
  codegenDependencies?: CodegenDependencies;
}

/** Everything `inputsHash` covers, read once from disk. */
export interface CollectedInputs {
  outputs: GeneratedOutputs;
  /** Negated globs that hide generated files from graphql-codegen. */
  excludeDocuments(recorded: readonly string[]): string[];
  /** The hash, leaving out the absolute paths in `recorded`. */
  hash(recorded?: readonly string[]): string;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function hasToJson(value: unknown): value is { toJSON(): unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "toJSON" in value &&
    typeof value.toJSON === "function"
  );
}

/**
 * Stable JSON serialization: object keys, Set members and Map entries are
 * sorted recursively so equivalent configs always produce the same bytes.
 * Non-JSON values are stringified.
 */
export function stableStringify(value: unknown): string {
  const sortSerialized = (entries: unknown[]): string[] =>
    entries.map((entry) => JSON.stringify(normalize(entry)) ?? "null").sort();
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) {
      return entry.map(normalize);
    }
    if (entry instanceof RegExp) {
      return { $regexp: String(entry) };
    }
    if (entry instanceof Set) {
      return { $set: sortSerialized([...entry]) };
    }
    if (entry instanceof Map) {
      return { $map: sortSerialized([...entry]) };
    }
    if (hasToJson(entry)) {
      return normalize(entry.toJSON()); // Date, URL
    }
    if (typeof entry === "object" && entry !== null) {
      const record = entry as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        if (record[key] !== undefined) {
          result[key] = normalize(record[key]);
        }
      }
      return result;
    }
    if (
      typeof entry === "function" ||
      typeof entry === "symbol" ||
      typeof entry === "bigint"
    ) {
      return String(entry);
    }
    if (typeof entry === "number" && !Number.isFinite(entry)) {
      return String(entry);
    }
    return entry;
  };
  return JSON.stringify(normalize(value)) ?? "null";
}

async function readIfExists(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

type FileInput = DocumentInput & { absolutePath: string };

/** Hash every file, dropping those that vanished or that `fingerprint` skips. */
async function hashFiles(
  files: readonly DiscoveredFile[],
  fingerprint: (file: string, bytes: Buffer) => Promise<string | null> | string,
): Promise<FileInput[]> {
  const inputs: FileInput[] = [];
  for (const file of files) {
    const bytes = await readIfExists(file.absolutePath);
    const hash = bytes === null ? null : await fingerprint(file.absolutePath, bytes);
    if (hash !== null) {
      inputs.push({ ...file, hash });
    }
  }
  return inputs;
}

/**
 * Resolve the source's document globs to sorted `{ relative path, content hash }`
 * entries. Generated outputs are excluded, mirroring the plucker's discovery.
 */
export async function collectDocumentInputs(
  sourceConfig: SourceConfig,
  configDir: string,
  ignorePaths: readonly string[] = [],
): Promise<DocumentInput[]> {
  const absoluteConfigDir = path.resolve(configDir);
  const outputs = collectGeneratedOutputs([{ sourceConfig }], absoluteConfigDir);
  for (const ignored of ignorePaths) {
    outputs.paths.add(path.resolve(ignored));
  }
  const files = await discoverDocuments(sourceConfig.documents, {
    cwd: absoluteConfigDir,
    configDir: absoluteConfigDir,
    outputs,
  });
  const inputs = await hashFiles(files, (_file, bytes) => hashArtifactBytes(bytes));
  return inputs.map(({ path: relativePath, hash }) => ({ path: relativePath, hash }));
}

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro|gts|gjs)$/i;

/**
 * Hash only the operations that graphql-codegen extracts from a code file, so
 * unrelated edits do not count. Null means the file has none. Falls back to the
 * whole file whenever extraction is not certain to match graphql-codegen.
 */
async function operationsHash(
  file: string,
  bytes: Buffer,
  codegen: CodegenDocuments,
): Promise<string | null> {
  if (codegen.customLoaders || !CODE_FILE.test(file)) {
    return hashArtifactBytes(bytes);
  }
  const code = bytes.toString("utf8").replaceAll("\r\n", "\n");
  // Without custom identifiers, every way to mark an operation contains one of
  // these words. This avoids parsing most files.
  const usesDefaults = Object.keys(codegen.pluckConfig).every(
    (key) => key === "skipIndent",
  );
  if (usesDefaults && !/gql|graphql/i.test(code)) {
    return null;
  }
  try {
    const operations = await gqlPluckFromCodeString(file, code, codegen.pluckConfig);
    return operations.length === 0
      ? null
      : hashUtf8(JSON.stringify(operations.map((operation) => operation.body)));
  } catch {
    return hashArtifactBytes(bytes);
  }
}

async function collectOperationInputs(
  codegen: CodegenDocuments,
  configDir: string,
  outputs: GeneratedOutputs,
): Promise<FileInput[]> {
  const files = new Map<string, DiscoveredFile>();
  for (const patterns of codegen.patternGroups) {
    for (const file of await discoverDocuments(patterns, {
      cwd: codegen.cwd,
      configDir,
      outputs,
    })) {
      files.set(file.path, file);
    }
  }
  const sorted = [...files.keys()].sort().map((key) => files.get(key)!);
  return hashFiles(sorted, (file, bytes) => operationsHash(file, bytes, codegen));
}

async function readConfigFile(
  configDir: string,
  configFile: string,
): Promise<string | null> {
  try {
    const contents = await fs.readFile(
      resolveAgainstConfigDir(configDir, configFile),
      "utf8",
    );
    return contents.replaceAll("\r\n", "\n");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Outputs of a source and its siblings, resolving codegen configFiles. */
export async function resolveGeneratedOutputs(
  sources: readonly SourceConfig[],
  configDir: string,
  codegenDependencies?: CodegenDependencies,
): Promise<GeneratedOutputs> {
  const views = await Promise.all(
    sources.map(async (sourceConfig) => {
      const codegen = await resolveCodegenDocuments(
        sourceConfig,
        configDir,
        codegenDependencies,
      );
      return codegen === null
        ? { sourceConfig }
        : { sourceConfig, generates: codegen.generates, codegenCwd: codegen.cwd };
    }),
  );
  return collectGeneratedOutputs(views, configDir);
}

/**
 * Read everything that determines this source's generated/custom artifacts:
 * the SDL hash, the documents, the serialized codegen config (including
 * `configFile` contents), and the custom hook command/outputs.
 *
 * Codegen depends on the operations inside its documents. A custom hook may
 * read the matched files in any way, so for it the whole files count. A source
 * with neither does not depend on documents at all.
 */
export async function collectInputs(
  options: InputsHashOptions,
): Promise<CollectedInputs> {
  const configDir = path.resolve(options.configDir);
  const { sourceConfig } = options;
  const { codegen, custom } = sourceConfig.outputs;

  const inlineClientSchema =
    options.clientSchema !== undefined &&
    isInlineClientSdl(options.clientSchema);
  const clientSchemaContents =
    options.clientSchema === undefined
      ? undefined
      : inlineClientSchema
        ? options.clientSchema.replaceAll("\r\n", "\n")
        : await readConfigFile(configDir, options.clientSchema);

  // Without codegen or a custom hook no document is read, so there is no need
  // to load any codegen configFile.
  const outputs =
    codegen === undefined && custom === undefined
      ? collectGeneratedOutputs([], configDir)
      : await resolveGeneratedOutputs(
          [sourceConfig, ...(options.siblingSources ?? [])],
          configDir,
          options.codegenDependencies,
        );
  for (const ignored of options.ignorePaths ?? []) {
    outputs.paths.add(path.resolve(ignored));
  }
  if (options.clientSchema !== undefined && !inlineClientSchema) {
    outputs.paths.add(resolveAgainstConfigDir(configDir, options.clientSchema));
  }

  const codegenDocuments = await resolveCodegenDocuments(
    sourceConfig,
    configDir,
    options.codegenDependencies,
  );
  const operations =
    codegenDocuments === null
      ? []
      : await collectOperationInputs(codegenDocuments, configDir, outputs);
  const files =
    custom === undefined
      ? []
      : await hashFiles(
          await discoverDocuments(sourceConfig.documents, {
            cwd: configDir,
            configDir,
            outputs,
          }),
          (_file, bytes) => hashArtifactBytes(bytes),
        );

  const material = {
    version: 2,
    sdlHash: options.sdlHash,
    ...(clientSchemaContents === undefined
      ? {}
      : { clientSchema: clientSchemaContents }),
    codegen:
      codegen === undefined
        ? null
        : {
            generates: codegen.generates ?? null,
            options: codegen.options ?? null,
            configFile:
              codegen.configFile === undefined
                ? null
                : await readConfigFile(configDir, codegen.configFile),
          },
    custom:
      custom === undefined
        ? null
        : {
            command: custom.command,
            cwd: custom.cwd ?? null,
            outputs: custom.outputs ?? [],
          },
  };

  return {
    outputs,
    excludeDocuments: (recorded) =>
      codegenDocuments === null
        ? []
        : exclusionGlobs(
            { ...outputs, paths: new Set([...outputs.paths, ...recorded]) },
            codegenDocuments.cwd,
          ),
    hash: (recorded = []) => {
      const excluded = new Set(recorded);
      const entries = (inputs: readonly FileInput[]): DocumentInput[] =>
        inputs
          .filter((input) => !excluded.has(input.absolutePath))
          .map(({ path: relativePath, hash }) => ({ path: relativePath, hash }));
      return hashUtf8(
        stableStringify({
          ...material,
          operations: entries(operations),
          files: entries(files),
        }),
      );
    },
  };
}

/**
 * Deterministic SHA-256 over the inputs described at `collectInputs`. Lockfiles
 * without it stay valid.
 */
export async function computeInputsHash(
  options: InputsHashOptions,
): Promise<string> {
  return (await collectInputs(options)).hash();
}
