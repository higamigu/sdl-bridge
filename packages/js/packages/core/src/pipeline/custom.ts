import * as path from "node:path";
import { readFileIfExists } from "../atomic-fs.js";
import type { CustomOutputConfig } from "../config.js";
import {
  runCommand,
  type CommandRunOptions,
  type CommandRunResult,
} from "../connectors/command.js";
import { PipelineError } from "../errors.js";
import { hashArtifactBytes } from "../hash.js";
import { toPosixRelative } from "../lockfile.js";
import type { Logger } from "../logger.js";

export interface CustomDependencies {
  /** Override the shell runner, primarily for tests. */
  run?: (options: CommandRunOptions) => Promise<CommandRunResult>;
  /** Override output reading, primarily for tests. */
  readFile?: (filePath: string) => Promise<Buffer | null>;
}

export interface CustomRunOptions {
  sourceName: string;
  /** Directory config-relative paths resolve against. */
  configDir: string;
  config: CustomOutputConfig;
  /** Absolute path to the resolved/canonical SDL snapshot. */
  sdlPath: string;
  /** Lowercase SHA-256 of the canonical SDL bytes. */
  hash: string;
  logger?: Logger;
  dependencies?: CustomDependencies;
}

export interface CustomArtifact {
  /** Absolute path that was hashed. */
  path: string;
  /** POSIX path relative to the config directory (lockfile key). */
  relativePath: string;
  /** Lowercase SHA-256 of the output file bytes. */
  hash: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Execute a custom hook command with canonical SDL context in the environment,
 * then hash every declared output for lockfile/tamper tracking.
 *
 * A non-zero exit code or a missing declared output fails the pipeline.
 */
export async function runCustomHook(
  options: CustomRunOptions,
): Promise<CustomArtifact[]> {
  const configDir = path.resolve(options.configDir);
  const sourceLabel = `[${options.sourceName}]`;
  const dependencies = options.dependencies ?? {};
  const run = dependencies.run ?? runCommand;
  const readFile = dependencies.readFile ?? readFileIfExists;

  const sdlPath = path.resolve(options.sdlPath);
  const cwd = path.resolve(configDir, options.config.cwd ?? ".");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SDL_BRIDGE_SOURCE: options.sourceName,
    SDL_BRIDGE_SDL_PATH: sdlPath,
    SDL_BRIDGE_HASH: options.hash,
  };

  let result: CommandRunResult;
  try {
    result = await run({
      cmd: options.config.command,
      cwd,
      env,
    });
  } catch (error) {
    throw new PipelineError(
      `${sourceLabel} custom command failed: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  if (result.exitCode !== 0) {
    throw new PipelineError(
      `${sourceLabel} custom command exited with code ${result.exitCode}: ${options.config.command}`,
    );
  }

  const artifacts: CustomArtifact[] = [];
  for (const output of options.config.outputs ?? []) {
    const absolutePath = path.resolve(configDir, output);
    const relativePath = toPosixRelative(configDir, absolutePath);
    const bytes = await readFile(absolutePath);
    if (bytes === null) {
      throw new PipelineError(
        `${sourceLabel} custom command did not produce declared output ${relativePath}`,
      );
    }
    const hash = hashArtifactBytes(bytes);
    options.logger?.debug(
      `${sourceLabel} tracked custom output ${relativePath} (${hash.slice(0, 12)})`,
    );
    artifacts.push({ path: absolutePath, relativePath, hash });
  }

  return artifacts;
}
