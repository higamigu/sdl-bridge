import { afterEach, describe, expect, it } from "vitest";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import {
  DEFAULT_BACKOFF_OPTIONS,
  HttpConnector,
  SseParser,
  computeBackoffDelay,
  hashBytes,
  isStaticSdlUrl,
  parseSseFrame,
  type SchemaUpdateReason,
} from "@sdl-bridge/core";
import {
  sleep,
  startHttpServer,
  sseHeaders,
  waitFor,
  writeSse,
} from "../../../test-utils/helpers.js";

const V1 = "type Query {\n  hello: String!\n}\n";
const V2 = "type Query {\n  hello: String!\n  world: Int\n}\n";
const V3 = "type Query {\n  hello: String\n}\n";

function etagFor(sdl: string): string {
  return `"sha256-${hashBytes(sdl)}"`;
}

describe("SSE parsing and backoff", () => {
  it("parses frames split across chunks, CRLF, comments, and multiline data", () => {
    const parser = new SseParser();
    expect(parser.push(": comment\nevent: connected\ndata: {\"a\":1}\n")).toEqual([]);
    const messages = parser.push(
      '\nevent: schema_updated\r\ndata: {"b":2}\r\ndata: tail\r\n\r\n',
    );
    expect(messages).toEqual([
      { event: "connected", data: '{"a":1}' },
      { event: "schema_updated", data: '{"b":2}\ntail' },
    ]);
    expect(parser.push("heartbeat: ignored\n\n")).toEqual([]);
    expect(parseSseFrame("data: hello")).toEqual({ event: "message", data: "hello" });
    expect(parseSseFrame(": only comment")).toBeNull();
  });

  it("uses 500ms base, 2x growth, a 10s cap, and +/-20% jitter", () => {
    const middle = () => 0.5;
    expect(computeBackoffDelay(0, {}, middle)).toBe(DEFAULT_BACKOFF_OPTIONS.baseMs);
    expect(computeBackoffDelay(1, {}, middle)).toBe(1_000);
    expect(computeBackoffDelay(2, {}, middle)).toBe(2_000);
    expect(computeBackoffDelay(10, {}, middle)).toBe(10_000);
    expect(computeBackoffDelay(0, {}, () => 0)).toBe(400);
    expect(computeBackoffDelay(0, {}, () => 1)).toBe(600);
  });

  it("detects static SDL URLs through pathname, ignoring query strings", () => {
    expect(isStaticSdlUrl("https://example.com/core/schema.graphql")).toBe(true);
    expect(isStaticSdlUrl("https://example.com/core/schema.gql?X-Signature=abc")).toBe(
      true,
    );
    expect(isStaticSdlUrl("https://example.com/core/schema.GRAPHQL?token=1")).toBe(true);
    expect(isStaticSdlUrl("http://127.0.0.1:4099")).toBe(false);
    expect(isStaticSdlUrl("not a url")).toBe(false);
  });
});

describe("HttpConnector", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it("uses If-None-Match and surfaces ETag 304s", async () => {
    const sdl = V1;
    const hash = hashBytes(sdl);
    const server = await startHttpServer((req, res) => {
      if (req.url !== "/v1/schema.graphql") {
        res.writeHead(404).end();
        return;
      }
      const etag = etagFor(sdl);
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag, "X-SDL-Hash": hash });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        ETag: etag,
        "X-SDL-Hash": hash,
      });
      res.end(sdl);
    });
    cleanups.push(server.close);

    const connector = new HttpConnector({ url: server.url, timeoutMs: 1_000 });
    const first = await connector.fetchOnce({ force: true });
    expect(first.kind).toBe("sdl");
    if (first.kind === "sdl") {
      expect(first.payload.hash).toBe(hash);
      expect(Buffer.from(first.payload.bytes).toString("utf8")).toBe(sdl);
    }

    const second = await connector.fetchOnce({ etagHash: hash });
    expect(second).toEqual({ kind: "unchanged", hash });

    const forced = await connector.fetchOnce({ force: true, etagHash: hash });
    expect(forced.kind).toBe("sdl");
  });

  it("fetches SDL from a direct static URL with signed query strings", async () => {
    const sdl = V1;
    const server = await startHttpServer((req, res) => {
      if (req.url?.startsWith("/schema.graphql?token=") !== true) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain", ETag: etagFor(sdl) });
      res.end(sdl);
    });
    cleanups.push(server.close);

    const connector = new HttpConnector({
      url: `${server.url}/schema.graphql?token=abc`,
      timeoutMs: 1_000,
    });
    expect(connector.isStatic).toBe(true);
    const outcome = await connector.fetchOnce({ force: true });
    expect(outcome.kind).toBe("sdl");
    if (outcome.kind === "sdl") {
      expect(outcome.payload.hash).toBe(hashBytes(sdl));
    }
  });

  it("reconnects with backoff and performs a catch-up fetch before resubscribing", async () => {
    let currentSdl = V1;
    let eventRequests = 0;
    const clients = new Set<ServerResponse>();
    const server = await startHttpServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === "/v1/schema.graphql") {
        const hash = hashBytes(currentSdl);
        const etag = etagFor(currentSdl);
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "X-SDL-Hash": hash });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          ETag: etag,
          "X-SDL-Hash": hash,
          "X-SDL-Source-Id": "test",
        });
        res.end(currentSdl);
        return;
      }
      if (pathname === "/v1/events") {
        eventRequests += 1;
        res.writeHead(200, sseHeaders());
        res.flushHeaders();
        clients.add(res);
        res.on("close", () => clients.delete(res));
        writeSse(res, "connected", {
          protocolVersion: 1,
          sourceId: "test",
          adapter: null,
          status: "ready",
          hash: hashBytes(currentSdl),
          updatedAt: null,
        });
        return;
      }
      res.writeHead(404).end();
    });
    cleanups.push(server.close);

    const updates: Array<{ hash: string; reason: SchemaUpdateReason }> = [];
    const schemaErrors: string[] = [];
    const connector = new HttpConnector({
      url: server.url,
      timeoutMs: 1_000,
      backoff: { baseMs: 5, factor: 1, capMs: 10, jitterRatio: 0 },
      onSchema: (payload, reason) => {
        updates.push({ hash: payload.hash, reason });
      },
      onUnchanged: () => true,
      onSchemaError: (event) => {
        schemaErrors.push(event.message);
      },
    });
    cleanups.push(() => connector.stop());

    await connector.start();
    await waitFor(() => updates.length === 1 && updates[0]?.reason === "initial");
    await waitFor(() => eventRequests >= 1);

    // Simulate a missed schema_updated event: change the schema and drop the
    // connection. Reconnect must catch up before opening the new stream.
    currentSdl = V2;
    for (const client of clients) {
      client.destroy();
    }
    await waitFor(
      () => updates.length === 2 && updates[1]?.reason === "catchup",
      { message: "expected catch-up fetch after reconnect" },
    );
    expect(updates[1]?.hash).toBe(hashBytes(V2));

    // A live schema_updated event triggers an immediate fetch too.
    await waitFor(() => eventRequests >= 2 && clients.size > 0);
    currentSdl = V3;
    const [client] = [...clients].slice(-1);
    if (client === undefined) {
      throw new Error("SSE client missing");
    }
    writeSse(client, "schema_updated", {
      sourceId: "test",
      hash: hashBytes(V3),
      previousHash: hashBytes(V2),
      updatedAt: new Date().toISOString(),
    });
    await waitFor(
      () => updates.length === 3 && updates[2]?.reason === "event",
      { message: "expected event-triggered fetch" },
    );
    expect(updates[2]?.hash).toBe(hashBytes(V3));

    const [liveClient] = [...clients].slice(-1);
    if (liveClient === undefined) {
      throw new Error("SSE client missing for schema_error");
    }
    writeSse(liveClient, "schema_error", {
      sourceId: "test",
      message: "SyntaxError: invalid syntax",
      traceback: "Traceback",
      servingLastKnownGood: true,
      hash: hashBytes(V3),
    });
    await waitFor(() => schemaErrors.length === 1, {
      message: "expected schema_error callback",
    });
    expect(schemaErrors[0]).toContain("SyntaxError");
  });

  it("polls static .graphql URLs with ETag conditional requests", async () => {
    let currentSdl = V1;
    let etagVersion = 1;
    let notModified = 0;
    const server = await startHttpServer((req, res) => {
      if (req.url?.startsWith("/schema.graphql") !== true) {
        res.writeHead(404).end();
        return;
      }
      const etag = `"artifact-v${etagVersion}"`;
      if (req.headers["if-none-match"] === etag) {
        notModified += 1;
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain", ETag: etag });
      res.end(currentSdl);
    });
    cleanups.push(server.close);

    const updates: string[] = [];
    const connector = new HttpConnector({
      url: `${server.url}/schema.graphql?token=abc`,
      pollIntervalMs: 20,
      timeoutMs: 1_000,
      onSchema: (payload) => {
        updates.push(payload.hash);
      },
      onUnchanged: () => true,
    });
    cleanups.push(() => connector.stop());

    await connector.start();
    await waitFor(() => updates.length === 1);
    expect(updates[0]).toBe(hashBytes(V1));
    await waitFor(() => notModified >= 1, {
      message: "expected polling to reuse the server ETag",
    });

    etagVersion = 2;
    currentSdl = V2;
    await waitFor(() => updates.length === 2, {
      message: "expected static URL poll to pick up new SDL",
    });
    expect(updates[1]).toBe(hashBytes(V2));
  });

  it("falls back to polling the configured URL when /v1/events returns 404", async () => {
    let currentSdl = V1;
    const server = await startHttpServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === "/v1/schema.graphql" || pathname === "/") {
        const etag = etagFor(currentSdl);
        const hash = hashBytes(currentSdl);
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "X-SDL-Hash": hash });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain", ETag: etag });
        res.end(currentSdl);
        return;
      }
      if (pathname === "/v1/events") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(404).end();
    });
    cleanups.push(server.close);

    const updates: string[] = [];
    const connector = new HttpConnector({
      url: server.url,
      pollIntervalMs: 20,
      timeoutMs: 1_000,
      onSchema: (payload) => {
        updates.push(payload.hash);
      },
      onUnchanged: () => true,
    });
    cleanups.push(() => connector.stop());

    await connector.start();
    await waitFor(() => updates.length === 1);
    await waitFor(() => server.requests.includes("/v1/events"));

    currentSdl = V2;
    await waitFor(() => updates.length === 2, {
      message: "expected polling fallback after /v1/events 404",
    });
    expect(updates[1]).toBe(hashBytes(V2));
    expect(server.requests).toContain("/");
  });

  it("retries a schema whose pipeline failed instead of trusting the next 304", async () => {
    let currentSdl = V1;
    const server = await startHttpServer((req, res) => {
      const etag = etagFor(currentSdl);
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag }).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain", ETag: etag });
      res.end(currentSdl);
    });
    cleanups.push(server.close);

    const attempts: string[] = [];
    const connector = new HttpConnector({
      url: `${server.url}/schema.graphql`,
      pollIntervalMs: 20,
      timeoutMs: 1_000,
      onSchema: (payload) => {
        attempts.push(payload.hash);
        if (attempts.length === 2) {
          throw new Error("transient codegen failure");
        }
      },
      onUnchanged: () => true,
    });
    cleanups.push(() => connector.stop());

    await connector.start();
    currentSdl = V2;
    await waitFor(() => connector.lastProcessedHash === hashBytes(V2), {
      message: "expected the failed schema to be retried",
    });
    expect(attempts).toEqual([hashBytes(V1), hashBytes(V2), hashBytes(V2)]);
  });

  it("handles a final SSE event that is not followed by a blank line", async () => {
    let streams = 0;
    const server = await startHttpServer((req, res) => {
      if (req.url === "/v1/events") {
        streams += 1;
        res.writeHead(200, sseHeaders());
        if (streams === 1) {
          res.end('event: schema_error\ndata: {"message":"last words"}');
        } else {
          res.flushHeaders();
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain", ETag: etagFor(V1) });
      res.end(V1);
    });
    cleanups.push(server.close);

    const schemaErrors: string[] = [];
    const connector = new HttpConnector({
      url: server.url,
      timeoutMs: 1_000,
      backoff: { baseMs: 5, factor: 1, capMs: 10, jitterRatio: 0 },
      onSchemaError: (event) => {
        schemaErrors.push(event.message);
      },
    });
    cleanups.push(() => connector.stop());

    await connector.start();
    await waitFor(() => streams >= 2);
    expect(schemaErrors).toEqual(["last words"]);
  });

  /** Sends headers and the start of a body that never ends. */
  async function startStalledServer(status = 200): Promise<string> {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(status, { "Content-Type": "text/plain" });
      res.write("type Query {");
    });
    cleanups.push(server.close);
    return server.url;
  }

  it("applies timeoutMs to a stalled response body", async () => {
    const connector = new HttpConnector({
      url: `${await startStalledServer()}/schema.graphql`,
      timeoutMs: 100,
    });
    await expect(connector.fetchOnce()).rejects.toThrow(/timed out after 100ms/);
  }, 3_000);

  it("aborts a stalled response body on stop()", async () => {
    const connector = new HttpConnector({
      url: `${await startStalledServer()}/schema.graphql`,
      timeoutMs: 60_000,
    });
    const started = connector.start();
    await sleep(100);
    await connector.stop();
    await started;
  }, 3_000);

  it("reconnects when a rejected event stream stalls its error body", async () => {
    let streams = 0;
    const server = await startHttpServer((req, res) => {
      if (req.url === "/v1/events") {
        streams += 1;
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.write("partial error");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end(V1);
    });
    cleanups.push(server.close);
    const connector = new HttpConnector({
      url: server.url,
      timeoutMs: 100,
      backoff: { baseMs: 5, factor: 1, capMs: 10, jitterRatio: 0 },
    });
    cleanups.push(() => connector.stop());
    await connector.start();
    await waitFor(() => streams >= 2, { timeoutMs: 2_000 });
  });

  describe("redirects", () => {
    const secrets = { "X-API-Key": "secret", Authorization: "Bearer token" };

    /** Records request headers; serves V1 and a short event stream. */
    async function startTarget(): Promise<{
      url: string;
      seen: Array<{ url: string | undefined; headers: IncomingHttpHeaders }>;
    }> {
      const seen: Array<{ url: string | undefined; headers: IncomingHttpHeaders }> = [];
      const server = await startHttpServer((req, res) => {
        seen.push({ url: req.url, headers: req.headers });
        if (req.url === "/v1/events") {
          res.writeHead(200, sseHeaders());
          res.flushHeaders();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain" }).end(V1);
      });
      cleanups.push(server.close);
      return { url: server.url, seen };
    }

    async function startRedirect(target: string): Promise<string> {
      const server = await startHttpServer((req, res) => {
        res.writeHead(302, { Location: `${target}${req.url ?? ""}` }).end();
      });
      cleanups.push(server.close);
      return server.url;
    }

    it("drops configured headers when a redirect leaves the origin", async () => {
      const target = await startTarget();
      const connector = new HttpConnector({
        url: await startRedirect(target.url),
        headers: secrets,
        timeoutMs: 1_000,
      });
      cleanups.push(() => connector.stop());
      await connector.start();
      await waitFor(() => target.seen.length === 2);

      expect(target.seen.map((request) => request.url)).toEqual([
        "/v1/schema.graphql",
        "/v1/events",
      ]);
      for (const { headers } of target.seen) {
        expect(headers["x-api-key"]).toBeUndefined();
        expect(headers.authorization).toBeUndefined();
        expect(headers.accept).toBeDefined();
      }
      expect(connector.lastProcessedHash).toBe(hashBytes(V1));
    });

    it("does not send dropped headers when redirected back", async () => {
      let origin = "";
      const seen: IncomingHttpHeaders[] = [];
      const server = await startHttpServer((req, res) => {
        if (req.url === "/schema.graphql") {
          res.writeHead(302, { Location: hop }).end();
          return;
        }
        seen.push(req.headers);
        res.writeHead(200, { "Content-Type": "text/plain" }).end(V1);
      });
      cleanups.push(server.close);
      origin = server.url;
      const back = await startHttpServer((_req, res) => {
        res.writeHead(302, { Location: `${origin}/final` }).end();
      });
      cleanups.push(back.close);
      const hop = back.url;

      const connector = new HttpConnector({
        url: `${origin}/schema.graphql`,
        headers: secrets,
        timeoutMs: 1_000,
      });
      await connector.fetchOnce();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.["x-api-key"]).toBeUndefined();
    });

    it("keeps configured headers on a same-origin relative redirect", async () => {
      const seen: IncomingHttpHeaders[] = [];
      const server = await startHttpServer((req, res) => {
        if (req.url === "/schema.graphql") {
          res.writeHead(307, { Location: "/moved" }).end();
          return;
        }
        seen.push(req.headers);
        res.writeHead(200, { "Content-Type": "text/plain" }).end(V1);
      });
      cleanups.push(server.close);
      const connector = new HttpConnector({
        url: `${server.url}/schema.graphql`,
        headers: secrets,
        timeoutMs: 1_000,
      });
      expect((await connector.fetchOnce()).kind).toBe("sdl");
      expect(seen[0]?.["x-api-key"]).toBe("secret");
      expect(seen[0]?.authorization).toBe("Bearer token");
    });

    it("gives up on a redirect loop", async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(302, { Location: "/schema.graphql" }).end();
      });
      cleanups.push(server.close);
      const connector = new HttpConnector({
        url: `${server.url}/schema.graphql`,
        timeoutMs: 2_000,
      });
      await expect(connector.fetchOnce()).rejects.toThrow(/too many redirects/i);
      expect(server.requests).toHaveLength(21);
    });

    it("refuses a redirect to a non-HTTP URL", async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(302, { Location: "data:text/plain,type Query { a: Int }" }).end();
      });
      cleanups.push(server.close);
      const connector = new HttpConnector({
        url: `${server.url}/schema.graphql`,
        timeoutMs: 1_000,
      });
      await expect(connector.fetchOnce()).rejects.toThrow(/unsupported redirect/i);
    });
  });
});
