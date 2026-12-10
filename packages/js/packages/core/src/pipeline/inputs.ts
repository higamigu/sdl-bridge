import { promises as fs } from "node:fs";
import * as path from "node:path";
import fg from "fast-glob";
import type { SourceConfig } from "../config.js";
import { hashArtifactBytes, hashUtf8 } from "../hash.js";
import { normalizeToPosix, resolveAgainstConfigDir } from "../lockfile.js";
import { isInlineClientSdl } from "../validator/client-schema.js";
import {
  DISCOVERY_IGNORES,
  generatedOutputPaths,
} from "../validator/pluck.js";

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
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Stable JSON serialization: object keys are sorted recursively so equivalent
 * configs always produce the same bytes. Non-JSON values are stringified.
 */
export function stableStringify(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) {
      return entry.map(normalize);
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

/**
 * Resolve the source's document globs to sorted `{ relative path, content hash }`
 * entries. Generated outputs are excluded, mirroring the plucker's discovery.
 */
export async function collectDocumentInputs(
  sourceConfig: SourceConfig,
  configDir: string,
  ignorePaths: readonly string[] = [],
): Promise<DocumentInput[]> {
  const patterns = sourceConfig.documents
    .map((pattern) => pattern.replaceAll("\\", "/"))
    .filter((pattern) => pattern.length > 0);
  if (patterns.length === 0) {
    return [];
  }

  const absoluteConfigDir = path.resolve(configDir);
  const matches = await fg(patterns, {
    cwd: absoluteConfigDir,
    absolute: true,
    onlyFiles: true,
    unique: true,
    dot: false,
    ignore: DISCOVERY_IGNORES,
  });

  const generated = generatedOutputPaths(sourceConfig, absoluteConfigDir);
  for (const ignored of ignorePaths) {
    generated.add(path.resolve(ignored));
  }
  const generatedDirs = [...generated].map((entry) =>
    entry.endsWith(path.sep) ? entry : `${entry}${path.sep}`,
  );
  const files = matches
    .map((match) => path.resolve(match))
    .filter(
      (match) =>
        !generated.has(match) &&
        !generatedDirs.some((directory) => match.startsWith(directory)),
    )
    .sort();

  const inputs: DocumentInput[] = [];
  for (const file of files) {
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(file);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        continue;
      }
      throw error;
    }
    inputs.push({
      path: normalizeToPosix(path.relative(absoluteConfigDir, file)),
      hash: hashArtifactBytes(bytes),
    });
  }
  return inputs;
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

/**
 * Deterministic SHA-256 over everything that determines this source's
 * generated/custom artifacts: the SDL hash, matched document contents, the
 * serialized codegen config (including `configFile` contents), and the custom
 * hook command/outputs. Backward compatible with lockfiles lacking it.
 */
export async function computeInputsHash(
  options: InputsHashOptions,
): Promise<string> {
  const configDir = path.resolve(options.configDir);
  const { sourceConfig } = options;
  const codegen = sourceConfig.outputs.codegen;
  const custom = sourceConfig.outputs.custom;

  const configFileContents =
    codegen?.configFile === undefined
      ? null
      : await readConfigFile(configDir, codegen.configFile);

  const inlineClientSchema =
    options.clientSchema !== undefined &&
    isInlineClientSdl(options.clientSchema);
  const clientSchemaPath =
    options.clientSchema === undefined || inlineClientSchema
      ? undefined
      : resolveAgainstConfigDir(configDir, options.clientSchema);
  const clientSchemaContents =
    options.clientSchema === undefined
      ? undefined
      : inlineClientSchema
        ? options.clientSchema.replaceAll("\r\n", "\n")
        : await readConfigFile(configDir, options.clientSchema);

  const ignorePaths = [
    ...(options.ignorePaths ?? []),
    ...(clientSchemaPath === undefined ? [] : [clientSchemaPath]),
  ];
  const documents = await collectDocumentInputs(
    sourceConfig,
    configDir,
    ignorePaths,
  );

  const material = {
    version: 1,
    sdlHash: options.sdlHash,
    documents,
    ...(clientSchemaContents === undefined
      ? {}
      : { clientSchema: clientSchemaContents }),
    codegen:
      codegen === undefined
        ? null
        : {
            generates: codegen.generates ?? null,
            options: codegen.options ?? null,
            configFile: configFileContents,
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

  return hashUtf8(stableStringify(material));
}
