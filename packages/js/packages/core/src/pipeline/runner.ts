import * as path from "node:path";
import { atomicWriteFile, readFileIfExists } from "../atomic-fs.js";
import type { SourceConfig, ValidationConfig } from "../config.js";
import { PipelineError } from "../errors.js";
import { hashArtifactBytes, hashBytes, matchSdlSnapshot } from "../hash.js";
import {
  resolveLockfilePath,
  toPosixRelative,
  type LockfileManager,
  type LockfileSourceEntry,
} from "../lockfile.js";
import type { Logger } from "../logger.js";
import type { SchemaPayload } from "../connectors/http.js";
import { resolveClientSchemaPointer } from "../validator/client-schema.js";
import { runCodegen, type CodegenDependencies } from "./codegen.js";
import { runCustomHook, type CustomDependencies } from "./custom.js";
import { recordedOutputs } from "../validator/discover.js";
import { collectInputs, type CollectedInputs } from "./inputs.js";

export const CACHE_DIRECTORY = "node_modules/.cache/sdl-bridge";

export type SyncStatus = "written" | "unchanged" | "coalesced";

export interface SyncResult {
  source: string;
  status: SyncStatus;
  hash: string;
  sdlPath: string;
  artifacts: Record<string, string>;
}

export interface SourceRunnerDependencies {
  atomicWrite?: (
    filePath: string,
    data: string | Uint8Array | ArrayBuffer,
  ) => Promise<void>;
  readFile?: (filePath: string) => Promise<Buffer | null>;
  now?: () => Date;
  codegen?: CodegenDependencies;
  custom?: CustomDependencies;
}

export interface SourceRunnerOptions {
  sourceName: string;
  sourceConfig: SourceConfig;
  configDir: string;
  lockfile: LockfileManager;
  /** Override for the cache fallback directory (absolute or config-relative). */
  cacheDir?: string;
  logger?: Logger;
  validation?: ValidationConfig;
  dependencies?: SourceRunnerDependencies;
  /** Every configured source, whose outputs are never inputs of this one. */
  sources?: Readonly<Record<string, SourceConfig>>;
}

interface QueueJob {
  payload: SchemaPayload;
  force: boolean;
  resolve: (result: SyncResult) => void;
  reject: (error: unknown) => void;
}

export interface SyncOptions {
  /** Bypass the hash/artifact short-circuit and rewrite every artifact. */
  force?: boolean;
}

/**
 * Owns one source's artifact pipeline. Jobs for a source are strictly serial;
 * while a job runs, newer jobs coalesce into a single trailing job.
 */
export class SourceRunner {
  readonly sourceName: string;
  readonly sdlPath: string;
  readonly sdlPathRelative: string;

  private readonly sourceConfig: SourceConfig;
  private readonly sources: Readonly<Record<string, SourceConfig>>;
  /** Never inputs: the lockfile and the cached SDL of every source. */
  private readonly ignorePaths: readonly string[];
  private readonly configDir: string;
  private readonly lockfile: LockfileManager;
  private readonly logger: Logger | undefined;
  private readonly validation: ValidationConfig | undefined;
  private readonly writeFile: NonNullable<SourceRunnerDependencies["atomicWrite"]>;
  private readonly readFile: NonNullable<SourceRunnerDependencies["readFile"]>;
  private readonly now: NonNullable<SourceRunnerDependencies["now"]>;
  private readonly codegenDependencies: CodegenDependencies | undefined;
  private readonly customDependencies: CustomDependencies | undefined;
  private readonly tracksSdlOutput: boolean;

  private readonly queue: QueueJob[] = [];
  private draining = false;
  private idleResolvers: Array<() => void> = [];

  constructor(options: SourceRunnerOptions) {
    this.sourceName = options.sourceName;
    this.sourceConfig = options.sourceConfig;
    this.sources = {
      ...options.sources,
      [options.sourceName]: options.sourceConfig,
    };
    this.configDir = path.resolve(options.configDir);
    this.lockfile = options.lockfile;
    this.logger = options.logger;
    this.validation = options.validation;
    this.writeFile = options.dependencies?.atomicWrite ?? atomicWriteFile;
    this.readFile = options.dependencies?.readFile ?? readFileIfExists;
    this.now = options.dependencies?.now ?? (() => new Date());
    this.codegenDependencies = options.dependencies?.codegen;
    this.customDependencies = options.dependencies?.custom;
    this.tracksSdlOutput = options.sourceConfig.outputs.sdl !== undefined;

    const cacheDirectory =
      options.cacheDir === undefined
        ? path.join(this.configDir, CACHE_DIRECTORY)
        : path.isAbsolute(options.cacheDir)
          ? options.cacheDir
          : path.resolve(this.configDir, options.cacheDir);

    const cachedSdlPath = (sourceName: string): string =>
      path.join(cacheDirectory, `${encodeURIComponent(sourceName)}.schema.graphql`);
    this.sdlPath = this.tracksSdlOutput
      ? path.resolve(this.configDir, options.sourceConfig.outputs.sdl!.path)
      : cachedSdlPath(options.sourceName);
    this.ignorePaths = [
      this.lockfile.lockfilePath,
      this.lockfile.lockPath,
      ...Object.keys(this.sources).map(cachedSdlPath),
    ];
    this.sdlPathRelative = toPosixRelative(this.configDir, this.sdlPath);
  }

  /** Queue a schema payload. Resolves when this generation has been handled. */
  sync(payload: SchemaPayload, options: SyncOptions = {}): Promise<SyncResult> {
    return new Promise<SyncResult>((resolve, reject) => {
      let force = options.force ?? false;
      if (this.queue.length > 0) {
        // Intermediate updates coalesce: keep only the newest trailing job.
        const replaced = this.queue.pop()!;
        force = Boolean(force || replaced.force);
        replaced.resolve(this.coalescedResult(replaced.payload));
      }
      this.queue.push({ payload, force, resolve, reject });
      void this.drain();
    });
  }

  /** Resolve once no job is running and the coalescing queue is empty. */
  async idle(): Promise<void> {
    if (!this.draining && this.queue.length === 0) {
      return;
    }
    await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
  }

  /** True when the lockfile entry and every tracked file still match `hash`. */
  async localStateIsCurrent(hash: string): Promise<boolean> {
    const entry = await this.lockfile.getSource(this.sourceName);
    return this.entryIsCurrent(entry, hash);
  }

  /**
   * Return an "unchanged" result when local state is intact, otherwise null.
   * Used after a 304 so the caller can decide whether to force a download.
   */
  async unchangedResult(hash: string): Promise<SyncResult | null> {
    const entry = await this.lockfile.getSource(this.sourceName);
    if (!(await this.entryIsCurrent(entry, hash))) {
      return null;
    }
    return {
      source: this.sourceName,
      status: "unchanged",
      hash,
      sdlPath: this.sdlPathRelative,
      artifacts: entry?.artifacts ?? {},
    };
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        try {
          job.resolve(await this.process(job.payload, job.force));
        } catch (error) {
          job.reject(error);
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length === 0) {
        const resolvers = this.idleResolvers;
        this.idleResolvers = [];
        for (const resolve of resolvers) {
          resolve();
        }
      }
    }
  }

  private async process(payload: SchemaPayload, force: boolean): Promise<SyncResult> {
    const bytes = payload.bytes;
    const hash = hashBytes(bytes);
    const clientSchema = resolveClientSchemaPointer(this.validation, this.configDir);
    const inputs = await this.collectInputs(hash, clientSchema);
    const recorded = await this.recordedOutputs(inputs);

    if (!force) {
      const entry = await this.lockfile.getSource(this.sourceName);
      if (await this.entryIsCurrent(entry, hash, inputs.hash(recorded))) {
        this.logger?.debug(
          `[${this.sourceName}] schema ${hash.slice(0, 12)} unchanged; skipping writes`,
        );
        return {
          source: this.sourceName,
          status: "unchanged",
          hash,
          sdlPath: this.sdlPathRelative,
          artifacts: entry?.artifacts ?? {},
        };
      }
    }

    if (
      this.sourceConfig.outputs.codegen !== undefined ||
      this.sourceConfig.outputs.custom !== undefined
    ) {
      this.logger?.debug(
        `[${this.sourceName}] starting artifact pipeline (sdl -> codegen -> custom -> lockfile)`,
      );
    }

    try {
      await this.writeFile(this.sdlPath, bytes);
    } catch (error) {
      throw new PipelineError(
        `[${this.sourceName}] failed to write SDL to ${this.sdlPath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const artifacts: Record<string, string> = {};
    if (this.tracksSdlOutput) {
      artifacts[this.sdlPath] = hashArtifactBytes(bytes);
    }

    // Exact artifact order: SDL staging, then codegen, then custom, then lockfile.
    const codegenConfig = this.sourceConfig.outputs.codegen;
    if (codegenConfig !== undefined) {
      const codegenArtifacts = await runCodegen({
        sourceName: this.sourceName,
        configDir: this.configDir,
        config: codegenConfig,
        schemaPath: this.sdlPath,
        ...(clientSchema === undefined ? {} : { clientSchema }),
        documents: this.sourceConfig.documents,
        excludeDocuments: inputs.excludeDocuments(recorded),
        ...(this.logger === undefined ? {} : { logger: this.logger }),
        ...(this.codegenDependencies === undefined
          ? {}
          : { dependencies: this.codegenDependencies }),
      });
      for (const artifact of codegenArtifacts) {
        artifacts[artifact.path] = artifact.hash;
      }
      this.logger?.info(
        `[${this.sourceName}] generated ${codegenArtifacts.length} codegen file${codegenArtifacts.length === 1 ? "" : "s"}`,
      );
    }

    const customConfig = this.sourceConfig.outputs.custom;
    if (customConfig !== undefined) {
      const customArtifacts = await runCustomHook({
        sourceName: this.sourceName,
        configDir: this.configDir,
        config: customConfig,
        sdlPath: this.sdlPath,
        hash,
        ...(this.logger === undefined ? {} : { logger: this.logger }),
        ...(this.customDependencies === undefined
          ? {}
          : { dependencies: this.customDependencies }),
      });
      for (const artifact of customArtifacts) {
        artifacts[artifact.path] = artifact.hash;
      }
      this.logger?.info(
        `[${this.sourceName}] custom hook tracked ${customArtifacts.length} output${customArtifacts.length === 1 ? "" : "s"}`,
      );
    }

    const lockfile = await this.lockfile.updateSource(this.sourceName, {
      sdlHash: hash,
      sdlPath: this.sdlPath,
      updatedAt: this.now().toISOString(),
      artifacts,
      // Files generated just now may have matched the documents before.
      inputsHash: inputs.hash([...recorded, ...Object.keys(artifacts)]),
    });
    const stored = lockfile.sources[this.sourceName];

    this.logger?.info(
      `[${this.sourceName}] wrote ${this.sdlPathRelative} (${hash.slice(0, 12)})`,
    );
    return {
      source: this.sourceName,
      status: "written",
      hash,
      sdlPath: this.sdlPathRelative,
      artifacts: stored?.artifacts ?? {},
    };
  }

  private coalescedResult(payload: SchemaPayload): SyncResult {
    return {
      source: this.sourceName,
      status: "coalesced",
      hash: hashBytes(payload.bytes),
      sdlPath: this.sdlPathRelative,
      artifacts: {},
    };
  }

  private async recordedOutputs(inputs: CollectedInputs): Promise<string[]> {
    return recordedOutputs(
      await this.lockfile.read(),
      Object.keys(this.sources),
      inputs.outputs,
      this.configDir,
    );
  }

  private async collectInputs(
    sdlHash: string,
    clientSchema: string | undefined = resolveClientSchemaPointer(
      this.validation,
      this.configDir,
    ),
  ): Promise<CollectedInputs> {
    const { [this.sourceName]: _own, ...siblings } = this.sources;
    return collectInputs({
      sourceConfig: this.sourceConfig,
      configDir: this.configDir,
      sdlHash,
      ...(clientSchema === undefined ? {} : { clientSchema }),
      ignorePaths: this.ignorePaths,
      siblingSources: Object.values(siblings),
      ...(this.codegenDependencies === undefined
        ? {}
        : { codegenDependencies: this.codegenDependencies }),
    });
  }

  private async entryIsCurrent(
    entry: LockfileSourceEntry | undefined,
    hash: string,
    inputsHash?: string,
  ): Promise<boolean> {
    if (
      entry === undefined ||
      entry.sdlHash !== hash ||
      entry.sdlPath !== this.sdlPathRelative
    ) {
      return false;
    }

    // Missing inputsHash means the entry predates freshness tracking; do not
    // short-circuit so the new record (and any stale artifacts) are refreshed.
    let expectedInputsHash = inputsHash;
    if (expectedInputsHash === undefined) {
      const inputs = await this.collectInputs(hash);
      expectedInputsHash = inputs.hash(await this.recordedOutputs(inputs));
    }
    if (entry.inputsHash !== expectedInputsHash) {
      return false;
    }

    // The resolved SDL path is checked even for the cache fallback; only the
    // cache path itself is excluded from the tamper-tracking artifacts map.
    const sdlBytes = await this.readFile(this.sdlPath);
    if (sdlBytes === null || matchSdlSnapshot(sdlBytes, hash) === null) {
      return false;
    }

    for (const [artifactPath, expectedHash] of Object.entries(entry.artifacts)) {
      const absolutePath = resolveLockfilePath(this.configDir, artifactPath);
      const bytes = await this.readFile(absolutePath);
      if (bytes === null || hashArtifactBytes(bytes) !== expectedHash) {
        return false;
      }
    }
    return true;
  }
}
