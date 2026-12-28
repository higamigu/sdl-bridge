import * as path from "node:path";
import fg from "fast-glob";
import type { SourceConfig } from "../config.js";
import { normalizeToPosix, type Lockfile } from "../lockfile.js";

export const DISCOVERY_IGNORES = ["**/node_modules/**", "**/.git/**", "**/dist/**"];

const DEFAULT_NEAR_OPERATION_EXTENSION = ".generated.ts";

/** What a set of sources writes. These files are never input documents. */
export interface GeneratedOutputs {
  /** Files, and directories in which every file is generated. */
  paths: Set<string>;
  /** Directories in which only files with this suffix are generated. */
  suffixes: Array<{ directory: string; suffix: string }>;
  /**
   * Directories that mix source and generated files with no way to tell them
   * apart. Only the lockfile knows which files were generated.
   */
  mixedDirectories: string[];
}

/** One source's outputs, with `generates` resolved from its configFile if known. */
export interface OutputsView {
  sourceConfig: SourceConfig;
  /** Overrides the inline `outputs.codegen.generates`. */
  generates?: Record<string, unknown>;
  /** Absolute directory `generates` keys resolve against. */
  codegenCwd?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `near-operation-file` preset writes next to the source documents, so its
 * target directory is the source tree itself. A preset may also be an imported
 * object without a name; its options identify it.
 */
function nearOperationExtension(target: unknown): string | null {
  if (!isRecord(target) || target.preset === undefined) {
    return null;
  }
  const presetConfig = isRecord(target.presetConfig) ? target.presetConfig : {};
  const matches =
    typeof target.preset === "string"
      ? target.preset.includes("near-operation-file")
      : "baseTypesPath" in presetConfig || "extension" in presetConfig;
  if (!matches) {
    return null;
  }
  return typeof presetConfig.extension === "string"
    ? presetConfig.extension
    : DEFAULT_NEAR_OPERATION_EXTENSION;
}

export function collectGeneratedOutputs(
  views: Iterable<OutputsView>,
  configDir: string,
): GeneratedOutputs {
  const outputs: GeneratedOutputs = {
    paths: new Set(),
    suffixes: [],
    mixedDirectories: [],
  };
  for (const { sourceConfig, generates, codegenCwd } of views) {
    const { sdl, codegen, custom } = sourceConfig.outputs;
    if (sdl !== undefined) {
      outputs.paths.add(path.resolve(configDir, sdl.path));
    }
    const inlineCwd = codegen?.options?.cwd;
    const cwd =
      codegenCwd ??
      path.resolve(configDir, typeof inlineCwd === "string" ? inlineCwd : ".");
    for (const [key, target] of Object.entries(generates ?? codegen?.generates ?? {})) {
      const absolute = path.resolve(cwd, key);
      const extension = nearOperationExtension(target);
      if (extension === null) {
        outputs.paths.add(absolute);
      } else if (extension.lastIndexOf(".") > 0) {
        outputs.suffixes.push({ directory: absolute, suffix: extension });
      } else {
        // A plain extension such as ".ts" also matches handwritten files.
        outputs.mixedDirectories.push(absolute);
      }
    }
    for (const customOutput of custom?.outputs ?? []) {
      outputs.paths.add(path.resolve(configDir, customOutput));
    }
  }
  return outputs;
}

/** Absolute paths this source generates and must not treat as input. */
export function generatedOutputPaths(
  sourceConfig: SourceConfig,
  configDir: string,
): Set<string> {
  return collectGeneratedOutputs([{ sourceConfig }], configDir).paths;
}

function isInside(file: string, directory: string): boolean {
  return file.startsWith(
    directory.endsWith(path.sep) ? directory : `${directory}${path.sep}`,
  );
}

export function isGeneratedFile(outputs: GeneratedOutputs, file: string): boolean {
  return (
    outputs.paths.has(file) ||
    [...outputs.paths].some((entry) => isInside(file, entry)) ||
    outputs.suffixes.some(
      ({ directory, suffix }) => file.endsWith(suffix) && isInside(file, directory),
    )
  );
}

/**
 * Artifacts recorded in the lockfile that the config alone does not identify as
 * generated: files in mixed directories, and all files of the sources named in
 * `unresolved` (their codegen `configFile` was not loaded).
 */
export function recordedOutputs(
  lockfile: Lockfile,
  sourceNames: Iterable<string>,
  outputs: GeneratedOutputs,
  configDir: string,
  unresolved: ReadonlySet<string> = new Set(),
): string[] {
  const recorded: string[] = [];
  for (const sourceName of sourceNames) {
    const artifacts = lockfile.sources[sourceName]?.artifacts ?? {};
    for (const artifact of Object.keys(artifacts)) {
      const absolute = path.resolve(configDir, artifact);
      if (
        unresolved.has(sourceName) ||
        outputs.mixedDirectories.some((directory) => isInside(absolute, directory))
      ) {
        recorded.push(absolute);
      }
    }
  }
  return recorded;
}

/** Negated globs, relative to `cwd`, that hide `outputs` from graphql-codegen. */
export function exclusionGlobs(outputs: GeneratedOutputs, cwd: string): string[] {
  // Match special characters with "?": the loaders of graphql-codegen turn the
  // backslashes of an escaped glob into slashes.
  const literal = (text: string): string => text.replace(/[*?|(){}[\]!+@]/g, "?");
  const toGlob = (target: string): string =>
    literal(normalizeToPosix(path.relative(cwd, target)));
  const globs = new Set<string>();
  for (const target of outputs.paths) {
    globs.add(`!${toGlob(target)}`);
    if (path.extname(target) === "") {
      globs.add(`!${toGlob(target)}/**`);
    }
  }
  for (const { directory, suffix } of outputs.suffixes) {
    const base = toGlob(directory);
    globs.add(`!${base === "" ? "" : `${base}/`}**/*${literal(suffix)}`);
  }
  return [...globs].sort();
}

export interface DiscoveredFile {
  absolutePath: string;
  /** POSIX path relative to the config directory. */
  path: string;
}

/**
 * Expand document globs relative to `cwd`, skipping dependencies, VCS data,
 * build output and generated files. Sorted by POSIX path so that the order is
 * the same on every operating system.
 */
export async function discoverDocuments(
  patterns: readonly string[],
  options: { cwd: string; configDir: string; outputs: GeneratedOutputs },
): Promise<DiscoveredFile[]> {
  const globs = patterns
    .map((pattern) => pattern.replaceAll("\\", "/"))
    .filter((pattern) => pattern.length > 0);
  if (globs.length === 0) {
    return [];
  }
  const matches = await fg(globs, {
    cwd: options.cwd,
    absolute: true,
    onlyFiles: true,
    unique: true,
    dot: false,
    ignore: DISCOVERY_IGNORES,
  });
  return matches
    .map((match) => path.resolve(match))
    .filter((absolutePath) => !isGeneratedFile(options.outputs, absolutePath))
    .map((absolutePath) => ({
      absolutePath,
      path: normalizeToPosix(path.relative(options.configDir, absolutePath)),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
