import { ConnectorError } from "../errors.js";
import { hashBytes, isSha256Hex } from "../hash.js";
import type { Logger } from "../logger.js";
import { fetchWithSafeRedirects } from "./redirects.js";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface SchemaPayload {
  /** Exact bytes received from the wire or read from disk. */
  bytes: Uint8Array;
  /** Lowercase SHA-256 of `bytes`. */
  hash: string;
  sourceId?: string;
  etag?: string;
  updatedAt?: string;
}

export type SchemaUpdateReason = "initial" | "event" | "poll" | "catchup" | "manual";

export interface SchemaUpdatedEvent {
  sourceId: string;
  hash: string;
  previousHash: string | null;
  updatedAt: string;
}

export interface SchemaErrorEvent {
  sourceId: string;
  message: string;
  traceback: string;
  servingLastKnownGood: boolean;
  hash: string | null;
}

export interface BackoffOptions {
  baseMs: number;
  factor: number;
  capMs: number;
  jitterRatio: number;
}

export const DEFAULT_BACKOFF_OPTIONS: BackoffOptions = {
  baseMs: 500,
  factor: 2,
  capMs: 10_000,
  jitterRatio: 0.2,
};

export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

/** Jittered exponential backoff: 500ms * 2^attempt capped at 10s, +/-20%. */
export function computeBackoffDelay(
  attempt: number,
  options: Partial<BackoffOptions> = {},
  random: () => number = Math.random,
): number {
  const resolved = { ...DEFAULT_BACKOFF_OPTIONS, ...options };
  const exponential = Math.min(
    resolved.capMs,
    resolved.baseMs * resolved.factor ** Math.max(0, attempt),
  );
  const jitterFactor = 1 + (random() * 2 - 1) * resolved.jitterRatio;
  return Math.max(1, Math.round(exponential * jitterFactor));
}

/** Detect direct static SDL URLs (query strings/signatures are ignored). */
export function isStaticSdlUrl(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith(".graphql") || pathname.endsWith(".gql");
  } catch {
    return false;
  }
}

export function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

export interface FetchSdlOptions {
  /** Omit If-None-Match and always download the SDL body. */
  force?: boolean;
  /** Hash for the If-None-Match header. Defaults to the connector's last hash. */
  etagHash?: string | null;
  signal?: AbortSignal;
}

export type FetchOutcome =
  | { kind: "unchanged"; hash: string | null }
  | { kind: "sdl"; payload: SchemaPayload };

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

/** Incremental SSE frame parser (handles LF and CRLF, split chunks, comments). */
export class SseParser {
  private buffer = "";

  push(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const messages: SseMessage[] = [];
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (match === null) {
        break;
      }
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const message = parseSseFrame(frame);
      if (message !== null) {
        messages.push(message);
      }
    }
    return messages;
  }

  flush(): SseMessage[] {
    if (this.buffer.length === 0) {
      return [];
    }
    const frame = this.buffer;
    this.buffer = "";
    const message = parseSseFrame(frame);
    return message === null ? [] : [message];
  }
}

export function parseSseFrame(frame: string): SseMessage | null {
  let event = "message";
  let id: string | undefined;
  let retry: number | undefined;
  const dataLines: string[] = [];

  for (const line of frame.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    switch (field) {
      case "event":
        event = value;
        break;
      case "data":
        dataLines.push(value);
        break;
      case "id":
        id = value;
        break;
      case "retry": {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) {
          retry = parsed;
        }
        break;
      }
      default:
        break;
    }
  }

  if (dataLines.length === 0 && event === "message") {
    return null;
  }
  const message: SseMessage = { event, data: dataLines.join("\n") };
  if (id !== undefined) {
    message.id = id;
  }
  if (retry !== undefined) {
    message.retry = retry;
  }
  return message;
}

export interface HttpConnectorOptions {
  /** sdl-bridge base URL or static `.graphql`/`.gql` URL. */
  url: string;
  headers?: Record<string, string>;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** Lockfile hash used for the first conditional request. */
  initialHash?: string | null;
  logger?: Logger;
  fetchImpl?: FetchLike;
  backoff?: Partial<BackoffOptions>;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onSchema?: (payload: SchemaPayload, reason: SchemaUpdateReason) => void | Promise<void>;
  /**
   * Called on 304. Return false when local artifacts are missing/tampered so
   * the connector forces a fresh download.
   */
  onUnchanged?: (info: {
    hash: string;
    reason: SchemaUpdateReason;
  }) => boolean | void | Promise<boolean | void>;
  onSchemaError?: (event: SchemaErrorEvent) => void | Promise<void>;
  onStreamError?: (error: Error) => void;
}

class NotEventStreamError extends Error {}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function attachAbort(
  parent: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (parent === undefined) {
    return () => undefined;
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return () => undefined;
  }
  const listener = (): void => controller.abort(parent.reason);
  parent.addEventListener("abort", listener, { once: true });
  return () => parent.removeEventListener("abort", listener);
}

export class HttpConnector {
  private readonly options: HttpConnectorOptions;
  private readonly fetchImpl: FetchLike;
  private readonly logger: Logger | undefined;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly backoffOptions: Partial<BackoffOptions>;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private running = false;
  private staticMode = false;
  private lastHash: string | null;
  private lastEtag: string | null = null;
  private abortController: AbortController | undefined;
  private loopPromise: Promise<void> | undefined;

  constructor(options: HttpConnectorOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.backoffOptions = options.backoff ?? {};
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;
    this.lastHash = options.initialHash ?? null;
    this.staticMode = isStaticSdlUrl(options.url);
  }

  get isStatic(): boolean {
    return this.staticMode;
  }

  get lastProcessedHash(): string | null {
    return this.lastHash;
  }

  private get baseUrl(): string {
    return stripTrailingSlashes(this.options.url);
  }

  private get schemaUrl(): string {
    return this.staticMode
      ? this.options.url
      : `${this.baseUrl}/v1/schema.graphql`;
  }

  private get eventsUrl(): string {
    return `${this.baseUrl}/v1/events`;
  }

  private buildHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers(this.options.headers);
    for (const [name, value] of Object.entries(extra ?? {})) {
      headers.set(name, value);
    }
    return headers;
  }

  /**
   * GET `url` and pass the response to `read`. The timeout and the abort
   * signals stay active until `read` settles, so they also cover the body.
   */
  private async request<T>(
    url: string,
    headers: Headers,
    read: (response: Response) => Promise<T>,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const unlinkParent = attachAbort(this.abortController?.signal, controller);
    const unlinkExternal = attachAbort(externalSignal, controller);
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchFollowingRedirects(
        url,
        headers,
        controller.signal,
      );
      return await read(response);
    } catch (error) {
      if (error instanceof ConnectorError) {
        throw error;
      }
      if (!this.running && this.abortController?.signal.aborted) {
        throw new ConnectorError(`Request aborted: ${url}`, { cause: error });
      }
      if (timedOut) {
        throw new ConnectorError(
          `Request timed out after ${this.timeoutMs}ms: ${url}`,
          { cause: error },
        );
      }
      if (externalSignal?.aborted) {
        throw new ConnectorError(`Request aborted: ${url}`, { cause: error });
      }
      throw new ConnectorError(`HTTP request failed: ${url}: ${errorMessage(error)}`, {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      unlinkParent();
      unlinkExternal();
    }
  }

  private fetchFollowingRedirects(
    url: string,
    headers: Headers,
    signal: AbortSignal,
  ): Promise<Response> {
    return fetchWithSafeRedirects(
      this.fetchImpl,
      url,
      { headers, signal },
      Object.keys(this.options.headers ?? {}),
    );
  }

  /**
   * Fetch the SDL once. Sends If-None-Match unless `force` is set, so callers
   * can use a lockfile hash to receive an inexpensive 304.
   */
  async fetchOnce(options: FetchSdlOptions = {}): Promise<FetchOutcome> {
    const conditionalHash =
      options.etagHash === undefined ? this.lastHash : options.etagHash;
    const extraHeaders: Record<string, string> = {
      Accept: "text/graphql, text/plain, */*",
    };
    let ifNoneMatch: string | null = null;
    if (!options.force) {
      if (options.etagHash === undefined && this.lastEtag !== null) {
        // Prefer the exact ETag returned by the server; static artifact hosts
        // often use opaque ETags rather than the protocol's sha256 form.
        ifNoneMatch = this.lastEtag;
      } else if (conditionalHash !== null && isSha256Hex(conditionalHash)) {
        ifNoneMatch = `"sha256-${conditionalHash}"`;
      }
    }
    if (ifNoneMatch !== null) {
      extraHeaders["If-None-Match"] = ifNoneMatch;
    }

    return this.request(
      this.schemaUrl,
      this.buildHeaders(extraHeaders),
      (response) => this.readSchemaResponse(response, conditionalHash),
      options.signal,
    );
  }

  private async readSchemaResponse(
    response: Response,
    conditionalHash: string | null,
  ): Promise<FetchOutcome> {
    if (response.status === 304) {
      const responseEtag = response.headers.get("etag");
      if (responseEtag !== null) {
        this.lastEtag = responseEtag;
      }
      return { kind: "unchanged", hash: conditionalHash };
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const snippet = body.trim().slice(0, 200);
      throw new ConnectorError(
        `GET ${this.schemaUrl} failed with HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
        { status: response.status },
      );
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const computedHash = hashBytes(bytes);
    const headerHash = response.headers.get("x-sdl-hash");
    if (isSha256Hex(headerHash) && headerHash !== computedHash) {
      this.logger?.warn(
        `X-SDL-Hash ${headerHash} does not match hashed bytes ${computedHash}; using byte-exact hash`,
      );
    }
    const etag = response.headers.get("etag") ?? undefined;
    const sourceId = response.headers.get("x-sdl-source-id") ?? undefined;
    return {
      kind: "sdl",
      payload: {
        bytes,
        hash: computedHash,
        ...(etag === undefined ? {} : { etag }),
        ...(sourceId === undefined ? {} : { sourceId }),
      },
    };
  }

  /**
   * Start watching. The initial fetch is awaited so callers know the first
   * sync ran; SSE/poll retries continue in the background until `stop()`.
   */
  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.abortController = new AbortController();

    try {
      await this.refresh("initial");
    } catch (error) {
      this.reportStreamError(error);
    }

    if (!this.running) {
      return;
    }

    if (this.staticMode) {
      this.loopPromise = this.pollLoop();
    } else {
      this.loopPromise = this.streamLoop();
    }
    void this.loopPromise.catch((error: unknown) => {
      if (this.running) {
        this.reportStreamError(error);
      }
    });
  }

  async stop(): Promise<void> {
    if (!this.running && this.abortController === undefined) {
      return;
    }
    this.running = false;
    this.abortController?.abort(new Error("sdl-bridge connector stopped"));
    const pending = this.loopPromise;
    this.loopPromise = undefined;
    await pending?.catch(() => undefined);
    this.abortController = undefined;
  }

  private async refresh(
    reason: SchemaUpdateReason,
    options: { force?: boolean; etagHash?: string | null } = {},
  ): Promise<void> {
    if (!this.running && reason !== "manual") {
      return;
    }
    const outcome = await this.fetchOnce({
      force: options.force,
      etagHash: options.etagHash,
      signal: this.abortController?.signal,
    });

    if (outcome.kind === "unchanged") {
      const hash = outcome.hash ?? this.lastHash;
      if (hash !== null) {
        this.lastHash = hash;
      }
      if (!options.force && this.options.onUnchanged !== undefined) {
        const intact = await this.options.onUnchanged({
          hash: hash ?? "",
          reason,
        });
        if (intact === false && this.running) {
          await this.refresh(reason, { force: true });
        }
      }
      return;
    }

    if (this.options.onSchema !== undefined) {
      await this.options.onSchema(outcome.payload, reason);
    }
    // Commit both only after the pipeline accepted the schema. Remembering the
    // ETag of a failed update would turn every retry into a 304.
    this.lastHash = outcome.payload.hash;
    this.lastEtag = outcome.payload.etag ?? null;
  }

  private async streamLoop(): Promise<void> {
    let attempt = 0;
    let firstAttempt = true;

    while (this.running) {
      if (!firstAttempt) {
        const delay = computeBackoffDelay(
          attempt,
          this.backoffOptions,
          this.random,
        );
        attempt += 1;
        this.logger?.debug(`Reconnecting to ${this.eventsUrl} in ${delay}ms`);
        await this.sleep(delay, this.abortController?.signal);
        if (!this.running) {
          return;
        }
        // Catch-up fetch before every reconnect so events missed while the
        // stream was down are never lost.
        try {
          await this.refresh("catchup");
        } catch (error) {
          this.reportStreamError(error);
        }
        if (!this.running) {
          return;
        }
      }
      firstAttempt = false;

      try {
        const connected = await this.openEventStream();
        if (!this.running) {
          return;
        }
        if (connected) {
          attempt = 0;
        }
      } catch (error) {
        if (!this.running) {
          return;
        }
        if (error instanceof NotEventStreamError) {
          this.staticMode = true;
          this.logger?.warn(
            `Endpoint ${this.options.url} does not expose /v1/events; falling back to ETag polling`,
          );
          try {
            await this.refresh("poll");
          } catch (pollError) {
            this.reportStreamError(pollError);
          }
          await this.pollLoop();
          return;
        }
        this.reportStreamError(error);
      }
    }
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      await this.sleep(this.pollIntervalMs, this.abortController?.signal);
      if (!this.running) {
        return;
      }
      try {
        await this.refresh("poll");
      } catch (error) {
        this.reportStreamError(error);
      }
    }
  }

  private async openEventStream(): Promise<boolean> {
    const controller = new AbortController();
    const unlinkParent = attachAbort(this.abortController?.signal, controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      let response: Response;
      try {
        response = await this.fetchFollowingRedirects(
          this.eventsUrl,
          this.buildHeaders({ Accept: "text/event-stream" }),
          controller.signal,
        );
      } catch (error) {
        if (timedOut) {
          throw new ConnectorError(
            `SSE connection timed out after ${this.timeoutMs}ms: ${this.eventsUrl}`,
            { cause: error },
          );
        }
        throw new ConnectorError(
          `SSE connection failed: ${this.eventsUrl}: ${errorMessage(error)}`,
          { cause: error },
        );
      }

      if (response.status === 404 || response.status === 405) {
        await response.body?.cancel().catch(() => undefined);
        throw new NotEventStreamError(
          `SSE endpoint returned HTTP ${response.status}`,
        );
      }
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new ConnectorError(
          `SSE endpoint rejected connection with HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
          { status: response.status },
        );
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/event-stream")) {
        await response.body?.cancel().catch(() => undefined);
        throw new NotEventStreamError(
          `SSE endpoint returned content-type ${contentType || "<missing>"}`,
        );
      }
      if (response.body === null) {
        throw new ConnectorError(
          `SSE endpoint returned an empty body: ${this.eventsUrl}`,
        );
      }

      // Only an accepted stream may stay open longer than the timeout.
      clearTimeout(timer);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      let connected = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          // A server may close right after its last event, without the blank line.
          const messages = done
            ? [...parser.push(decoder.decode()), ...parser.flush()]
            : parser.push(decoder.decode(value, { stream: true }));
          for (const message of messages) {
            if (await this.handleSseMessage(message)) {
              connected = true;
            }
            if (!this.running) {
              return connected;
            }
          }
          if (done) {
            break;
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      return connected;
    } finally {
      clearTimeout(timer);
      unlinkParent();
    }
  }

  /** Returns true when the message marks a healthy connection. */
  private async handleSseMessage(message: SseMessage): Promise<boolean> {
    switch (message.event) {
      case "connected": {
        const payload = safeJson(message.data);
        const remoteHash =
          typeof payload?.hash === "string" && isSha256Hex(payload.hash)
            ? payload.hash
            : null;
        if (remoteHash !== null && remoteHash !== this.lastHash) {
          await this.refresh("catchup", { etagHash: null });
        }
        return true;
      }
      case "schema_updated": {
        const payload = safeJson(message.data);
        const remoteHash = typeof payload?.hash === "string" ? payload.hash : null;
        if (remoteHash !== null && remoteHash !== this.lastHash) {
          await this.refresh("event", { etagHash: null });
        }
        return false;
      }
      case "schema_error": {
        const payload = safeJson(message.data);
        const event: SchemaErrorEvent = {
          sourceId:
            typeof payload?.sourceId === "string" ? payload.sourceId : "",
          message:
            typeof payload?.message === "string" ? payload.message : "Unknown schema error",
          traceback:
            typeof payload?.traceback === "string" ? payload.traceback : "",
          servingLastKnownGood:
            typeof payload?.servingLastKnownGood === "boolean"
              ? payload.servingLastKnownGood
              : false,
          hash:
            typeof payload?.hash === "string" && isSha256Hex(payload.hash)
              ? payload.hash
              : null,
        };
        this.logger?.warn(
          `Schema error from ${event.sourceId || this.options.url}: ${event.message}`,
        );
        await this.options.onSchemaError?.(event);
        return false;
      }
      case "heartbeat":
        return false;
      default:
        this.logger?.debug(`Ignoring SSE event ${JSON.stringify(message.event)}`);
        return false;
    }
  }

  private reportStreamError(error: unknown): void {
    const resolved = toError(error);
    this.logger?.warn(`sdl-bridge HTTP connector (${this.options.url}): ${resolved.message}`);
    try {
      this.options.onStreamError?.(resolved);
    } catch {
      // A broken listener must never take down the connector.
    }
  }
}

function safeJson(data: string): Record<string, unknown> | null {
  if (data.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
