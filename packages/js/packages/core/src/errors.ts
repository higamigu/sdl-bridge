/** Base class for all structured sdl-bridge errors. */
export class SdlBridgeError extends Error {
  readonly code: string;

  constructor(message: string, options?: ErrorOptions & { code?: string }) {
    super(message, options);
    this.name = new.target.name;
    this.code = options?.code ?? "SDL_BRIDGE_ERROR";
  }
}

/** Invalid or missing configuration. */
export class ConfigError extends SdlBridgeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, code: "CONFIG_ERROR" });
  }
}

/** Invalid, unreadable, or unwritable `.sdl-bridge.lock.json` data. */
export class LockfileError extends SdlBridgeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, code: "LOCKFILE_ERROR" });
  }
}

/** Network/connector failure (HTTP, SSE, file, or subprocess). */
export class ConnectorError extends SdlBridgeError {
  readonly status: number | undefined;

  constructor(
    message: string,
    options?: ErrorOptions & { status?: number },
  ) {
    super(message, { ...options, code: "CONNECTOR_ERROR" });
    this.status = options?.status;
  }
}

/** Artifact generation or lockfile update failed. */
export class PipelineError extends SdlBridgeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, code: "PIPELINE_ERROR" });
  }
}
