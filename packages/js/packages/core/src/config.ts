import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { createJiti } from "jiti";
import { ConfigError } from "./errors.js";

export type StalePolicy = "off" | "warn" | "if-reachable" | "strict";

export interface HttpSourceEndpoint {
  type: "http";
  /** Base sdl-bridge server URL or a direct static `.graphql`/`.gql` URL. */
  url: string;
  headers?: Record<string, string>;
  /** ETag polling interval for static endpoints. Default: 5000. */
  pollIntervalMs?: number;
  /** Request timeout in milliseconds. Default: 10000. */
  timeoutMs?: number;
}

export interface FileSourceEndpoint {
  type: "file";
  path: string;
}

export interface CommandSourceEndpoint {
  type: "command";
  cmd: string;
  cwd?: string;
  watchPaths?: string[];
}

export type SourceEndpoint =
  | HttpSourceEndpoint
  | FileSourceEndpoint
  | CommandSourceEndpoint;

export interface SdlOutputConfig {
  path: string;
}

export interface CodegenOutputConfig {
  configFile?: string;
  generates?: Record<string, unknown>;
  options?: Record<string, unknown>;
}

export interface CustomOutputConfig {
  command: string;
  cwd?: string;
  outputs?: string[];
}

export interface SourceOutputs {
  sdl?: SdlOutputConfig;
  codegen?: CodegenOutputConfig;
  custom?: CustomOutputConfig;
}

export interface SourceConfig {
  source: SourceEndpoint;
  ciSource?: SourceEndpoint;
  documents: string[];
  outputs: SourceOutputs;
  stalePolicy?: StalePolicy;
}

export type ValidationRulePolicy = "off" | "warn" | "error";

export interface ValidationRulesConfig {
  noUnusedFragments?: ValidationRulePolicy;
  loneAnonymousOperation?: ValidationRulePolicy;
  uniqueOperationNames?: ValidationRulePolicy;
}

export interface ValidationConfig {
  tagNames?: string[];
  failOnWarnings?: boolean;
  /** Explicit interpolation expression -> fragment name fallback map. */
  fragmentAliases?: Record<string, string>;
  /** Reject anonymous operations instead of validating each document. */
  requireNamedOperations?: boolean;
  /** Directive names that annotate client-only selections. Default: ["client"]. */
  clientDirectives?: string[];
  /** Inline SDL or a config-relative `.graphql` path for client-only fields. */
  clientSchema?: string;
  rules?: ValidationRulesConfig;
}

export interface SdlBridgeConfig {
  lockfile?: string;
  validation?: ValidationConfig;
  stalePolicy?: StalePolicy;
  tamperCheck?: boolean;
  sources: Record<string, SourceConfig>;
}

export interface LoadedConfig {
  config: SdlBridgeConfig;
  configPath: string;
  configDir: string;
}

export interface LoadConfigOptions {
  /** Directory to start the upward config search from. Default: process.cwd(). */
  cwd?: string;
  /** Explicit config path; relative paths resolve against `cwd`. */
  configPath?: string;
}

export const CONFIG_FILE_NAMES = [
  "sdl-bridge.config.ts",
  "sdl-bridge.config.mts",
  "sdl-bridge.config.mjs",
  "sdl-bridge.config.js",
  "sdl-bridge.config.json",
] as const;

const STALE_POLICIES: readonly StalePolicy[] = [
  "off",
  "warn",
  "if-reachable",
  "strict",
];

/** Identity helper that gives config files editor type-checking. */
export function defineConfig<T extends SdlBridgeConfig>(config: T): T {
  return config;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Search upward from `startDir` for the first supported config file. */
export function findConfigFile(startDir: string = process.cwd()): string | null {
  let directory = path.resolve(startDir);
  for (;;) {
    for (const fileName of CONFIG_FILE_NAMES) {
      const candidate = path.join(directory, fileName);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return null;
    }
    directory = parent;
  }
}

async function loadConfigModule(configPath: string): Promise<unknown> {
  if (configPath.endsWith(".json")) {
    let raw: string;
    try {
      raw = await readFile(configPath, "utf8");
    } catch (error) {
      throw new ConfigError(`Failed to read config file ${configPath}`, { cause: error });
    }
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new ConfigError(`Config file ${configPath} is not valid JSON`, { cause: error });
    }
  }

  try {
    const jiti = createJiti(configPath, {
      interopDefault: true,
      moduleCache: false,
      fsCache: false,
    });
    return await jiti.import(configPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Failed to load config file ${configPath}: ${message}`, {
      cause: error,
    });
  }
}

function configError(configPath: string, location: string, message: string): never {
  throw new ConfigError(`Invalid sdl-bridge config ${configPath}: ${location} ${message}`);
}

function validateStalePolicy(
  value: unknown,
  configPath: string,
  location: string,
): asserts value is StalePolicy | undefined {
  if (value !== undefined && !STALE_POLICIES.includes(value as StalePolicy)) {
    configError(
      configPath,
      location,
      `must be one of ${STALE_POLICIES.map((policy) => JSON.stringify(policy)).join(", ")}`,
    );
  }
}

function validateStringArray(
  value: unknown,
  configPath: string,
  location: string,
  options: { required?: boolean; allowEmpty?: boolean } = {},
): asserts value is string[] | undefined {
  if (value === undefined) {
    if (options.required) {
      configError(configPath, location, "is required");
    }
    return;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    configError(configPath, location, "must be an array of strings");
  }
  if (!options.allowEmpty && value.length === 0) {
    configError(configPath, location, "must not be empty");
  }
  if (value.some((item) => item.length === 0)) {
    configError(configPath, location, "must not contain empty strings");
  }
}

function validateStringRecord(
  value: unknown,
  configPath: string,
  location: string,
): asserts value is Record<string, string> | undefined {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    configError(configPath, location, "must be an object of string values");
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key.length === 0) {
      configError(configPath, location, "must not contain empty keys");
    }
    if (typeof entry !== "string" || entry.length === 0) {
      configError(configPath, `${location}.${key}`, "must be a non-empty string");
    }
  }
}

const VALIDATION_RULE_POLICIES: readonly ValidationRulePolicy[] = [
  "off",
  "warn",
  "error",
];

function validateValidationRules(
  value: unknown,
  configPath: string,
  location: string,
): void {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    configError(configPath, location, "must be an object");
  }
  for (const rule of [
    "noUnusedFragments",
    "loneAnonymousOperation",
    "uniqueOperationNames",
  ] as const) {
    const policy = value[rule];
    if (
      policy !== undefined &&
      !VALIDATION_RULE_POLICIES.includes(policy as ValidationRulePolicy)
    ) {
      configError(
        configPath,
        `${location}.${rule}`,
        `must be one of ${VALIDATION_RULE_POLICIES.map((entry) => JSON.stringify(entry)).join(", ")}`,
      );
    }
  }
}

function validateHeaders(
  value: unknown,
  configPath: string,
  location: string,
): asserts value is Record<string, string> | undefined {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    configError(configPath, location, "must be an object of string headers");
  }
  for (const [headerName, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string") {
      configError(configPath, `${location}.${headerName}`, "must be a string");
    }
  }
}

function validatePositiveNumber(
  value: unknown,
  configPath: string,
  location: string,
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    configError(configPath, location, "must be a positive number");
  }
}

function validateEndpoint(
  value: unknown,
  configPath: string,
  location: string,
): asserts value is SourceEndpoint {
  if (!isRecord(value)) {
    configError(configPath, location, "must be an object");
  }
  switch (value.type) {
    case "http": {
      if (typeof value.url !== "string" || value.url.length === 0) {
        configError(configPath, `${location}.url`, "must be a non-empty string");
      }
      let parsed: URL;
      try {
        parsed = new URL(value.url);
      } catch {
        configError(configPath, `${location}.url`, "must be a valid absolute URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        configError(configPath, `${location}.url`, "must use http or https");
      }
      validateHeaders(value.headers, configPath, `${location}.headers`);
      validatePositiveNumber(value.pollIntervalMs, configPath, `${location}.pollIntervalMs`);
      validatePositiveNumber(value.timeoutMs, configPath, `${location}.timeoutMs`);
      break;
    }
    case "file": {
      if (typeof value.path !== "string" || value.path.length === 0) {
        configError(configPath, `${location}.path`, "must be a non-empty string");
      }
      break;
    }
    case "command": {
      if (typeof value.cmd !== "string" || value.cmd.length === 0) {
        configError(configPath, `${location}.cmd`, "must be a non-empty string");
      }
      if (value.cwd !== undefined && typeof value.cwd !== "string") {
        configError(configPath, `${location}.cwd`, "must be a string");
      }
      validateStringArray(value.watchPaths, configPath, `${location}.watchPaths`, {
        allowEmpty: true,
      });
      break;
    }
    default:
      configError(
        configPath,
        `${location}.type`,
        'must be one of "http", "file", or "command"',
      );
  }
}

function validateOutputs(
  value: unknown,
  configPath: string,
  location: string,
): asserts value is SourceOutputs {
  if (!isRecord(value)) {
    configError(configPath, location, "must be an object");
  }
  const configured = ["sdl", "codegen", "custom"].filter((key) => value[key] !== undefined);
  if (configured.length === 0) {
    configError(configPath, location, "must define at least one of sdl, codegen, or custom");
  }

  if (value.sdl !== undefined) {
    if (!isRecord(value.sdl)) {
      configError(configPath, `${location}.sdl`, "must be an object");
    }
    if (typeof value.sdl.path !== "string" || value.sdl.path.length === 0) {
      configError(configPath, `${location}.sdl.path`, "must be a non-empty string");
    }
  }

  if (value.codegen !== undefined) {
    if (!isRecord(value.codegen)) {
      configError(configPath, `${location}.codegen`, "must be an object");
    }
    if (value.codegen.configFile === undefined && value.codegen.generates === undefined) {
      configError(
        configPath,
        `${location}.codegen`,
        "must define configFile or generates",
      );
    }
    if (
      value.codegen.configFile !== undefined &&
      (typeof value.codegen.configFile !== "string" || value.codegen.configFile.length === 0)
    ) {
      configError(configPath, `${location}.codegen.configFile`, "must be a non-empty string");
    }
    if (value.codegen.generates !== undefined && !isRecord(value.codegen.generates)) {
      configError(configPath, `${location}.codegen.generates`, "must be an object");
    }
    if (value.codegen.options !== undefined && !isRecord(value.codegen.options)) {
      configError(configPath, `${location}.codegen.options`, "must be an object");
    }
  }

  if (value.custom !== undefined) {
    if (!isRecord(value.custom)) {
      configError(configPath, `${location}.custom`, "must be an object");
    }
    if (typeof value.custom.command !== "string" || value.custom.command.length === 0) {
      configError(configPath, `${location}.custom.command`, "must be a non-empty string");
    }
    if (value.custom.cwd !== undefined && typeof value.custom.cwd !== "string") {
      configError(configPath, `${location}.custom.cwd`, "must be a string");
    }
    validateStringArray(value.custom.outputs, configPath, `${location}.custom.outputs`, {
      allowEmpty: true,
    });
  }
}

function validateSourceConfig(
  value: unknown,
  configPath: string,
  location: string,
): asserts value is SourceConfig {
  if (!isRecord(value)) {
    configError(configPath, location, "must be an object");
  }
  validateEndpoint(value.source, configPath, `${location}.source`);
  if (value.ciSource !== undefined) {
    validateEndpoint(value.ciSource, configPath, `${location}.ciSource`);
  }
  validateStringArray(value.documents, configPath, `${location}.documents`, {
    required: true,
    allowEmpty: true,
  });
  validateOutputs(value.outputs, configPath, `${location}.outputs`);
  validateStalePolicy(value.stalePolicy, configPath, `${location}.stalePolicy`);
}

function normalizeCodegenDestination(
  key: string,
  configDir: string,
  cwd: unknown,
): string {
  const workingDir =
    typeof cwd === "string" && cwd.length > 0
      ? path.resolve(configDir, cwd)
      : configDir;
  return path.isAbsolute(key) ? path.resolve(key) : path.resolve(workingDir, key);
}

/**
 * Reject two sources that resolve to the same destination: SDL snapshots,
 * inline codegen `generates` keys, or custom tracked outputs.
 */
function validateUniqueOutputs(
  sources: Record<string, unknown>,
  configPath: string,
  configDir: string,
): void {
  const sdlOwners = new Map<string, string>();
  const codegenOwners = new Map<string, string>();
  const customOwners = new Map<string, string>();

  const claim = (
    owners: Map<string, string>,
    destination: string,
    sourceName: string,
    location: string,
    description: string,
  ): void => {
    const existing = owners.get(destination);
    if (existing !== undefined && existing !== sourceName) {
      configError(
        configPath,
        location,
        `duplicates ${description} of source "${existing}" (both resolve to ${JSON.stringify(destination)})`,
      );
    }
    if (existing === undefined) {
      owners.set(destination, sourceName);
    }
  };

  for (const [sourceName, sourceValue] of Object.entries(sources)) {
    const source = sourceValue as SourceConfig;
    const outputs = source.outputs;

    if (outputs.sdl !== undefined) {
      claim(
        sdlOwners,
        path.resolve(configDir, outputs.sdl.path),
        sourceName,
        `sources.${sourceName}.outputs.sdl.path`,
        "an SDL output path",
      );
    }

    const codegen = outputs.codegen;
    if (codegen?.generates !== undefined) {
      for (const key of Object.keys(codegen.generates)) {
        claim(
          codegenOwners,
          normalizeCodegenDestination(key, configDir, codegen.options?.cwd),
          sourceName,
          `sources.${sourceName}.outputs.codegen.generates`,
          "a codegen generates target",
        );
      }
    }

    for (const output of outputs.custom?.outputs ?? []) {
      claim(
        customOwners,
        path.resolve(configDir, output),
        sourceName,
        `sources.${sourceName}.outputs.custom.outputs`,
        "a custom output path",
      );
    }
  }
}

/** Validate an unknown value as an SdlBridgeConfig. Throws ConfigError. */
export function validateConfig(
  value: unknown,
  configPath = "<memory>",
  configDir?: string,
): asserts value is SdlBridgeConfig {
  if (!isRecord(value)) {
    configError(configPath, "config", "must export an object");
  }

  if (value.lockfile !== undefined) {
    if (typeof value.lockfile !== "string" || value.lockfile.length === 0) {
      configError(configPath, "lockfile", "must be a non-empty string");
    }
  }
  if (value.tamperCheck !== undefined && typeof value.tamperCheck !== "boolean") {
    configError(configPath, "tamperCheck", "must be a boolean");
  }
  validateStalePolicy(value.stalePolicy, configPath, "stalePolicy");

  if (value.validation !== undefined) {
    if (!isRecord(value.validation)) {
      configError(configPath, "validation", "must be an object");
    }
    validateStringArray(value.validation.tagNames, configPath, "validation.tagNames");
    if (
      value.validation.failOnWarnings !== undefined &&
      typeof value.validation.failOnWarnings !== "boolean"
    ) {
      configError(configPath, "validation.failOnWarnings", "must be a boolean");
    }
    if (
      value.validation.requireNamedOperations !== undefined &&
      typeof value.validation.requireNamedOperations !== "boolean"
    ) {
      configError(
        configPath,
        "validation.requireNamedOperations",
        "must be a boolean",
      );
    }
    validateStringRecord(
      value.validation.fragmentAliases,
      configPath,
      "validation.fragmentAliases",
    );
    validateStringArray(
      value.validation.clientDirectives,
      configPath,
      "validation.clientDirectives",
      { allowEmpty: true },
    );
    if (
      value.validation.clientSchema !== undefined &&
      (typeof value.validation.clientSchema !== "string" ||
        value.validation.clientSchema.length === 0)
    ) {
      configError(
        configPath,
        "validation.clientSchema",
        "must be a non-empty string",
      );
    }
    validateValidationRules(
      value.validation.rules,
      configPath,
      "validation.rules",
    );
  }

  if (!isRecord(value.sources)) {
    configError(configPath, "sources", "must be an object");
  }
  const sourceNames = Object.keys(value.sources);
  if (sourceNames.length === 0) {
    configError(configPath, "sources", "must define at least one source");
  }
  for (const sourceName of sourceNames) {
    if (sourceName.length === 0) {
      configError(configPath, "sources", "must not contain empty source names");
    }
    validateSourceConfig(value.sources[sourceName], configPath, `sources.${sourceName}`);
  }

  const resolvedConfigDir =
    configDir ??
    (configPath === "<memory>" || configPath === "<config>"
      ? process.cwd()
      : path.dirname(path.resolve(configPath)));
  validateUniqueOutputs(
    value.sources as Record<string, unknown>,
    configPath,
    resolvedConfigDir,
  );
}

function unwrapDefaultExport(imported: unknown): unknown {
  if (isRecord(imported) && "default" in imported) {
    return imported.default;
  }
  return imported;
}

/** Load and validate an sdl-bridge config, searching upward from `cwd`. */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  let configPath: string;

  if (options.configPath !== undefined) {
    const explicitPath = path.resolve(cwd, options.configPath);
    if (!existsSync(explicitPath)) {
      throw new ConfigError(`Config file not found: ${explicitPath}`);
    }
    if (statSync(explicitPath).isDirectory()) {
      const found = findConfigFile(explicitPath);
      if (found === null) {
        throw new ConfigError(
          `No supported config file found in ${explicitPath} (expected ${CONFIG_FILE_NAMES.join(", ")})`,
        );
      }
      configPath = found;
    } else {
      configPath = explicitPath;
    }
  } else {
    const found = findConfigFile(cwd);
    if (found === null) {
      throw new ConfigError(
        `No sdl-bridge config found searching upward from ${cwd} (expected ${CONFIG_FILE_NAMES.join(", ")})`,
      );
    }
    configPath = found;
  }

  let imported = await loadConfigModule(configPath);
  imported = unwrapDefaultExport(imported);
  if (typeof imported === "function") {
    imported = await (imported as () => unknown | Promise<unknown>)();
    imported = unwrapDefaultExport(imported);
  }
  validateConfig(imported, configPath);
  return {
    config: imported,
    configPath,
    configDir: path.dirname(configPath),
  };
}
