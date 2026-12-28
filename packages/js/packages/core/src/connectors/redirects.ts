import type { FetchLike } from "./http.js";

/** Same limit as the Fetch specification. */
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = ["authorization", "cookie", "proxy-authorization"];

/**
 * GET `url`, following redirects without leaking credentials.
 *
 * `fetch` drops only `Authorization` and `Cookie` when a redirect leaves the
 * origin, so custom authentication headers such as `X-API-Key` would reach the
 * other host. This also drops every header named in `configuredHeaders`, and
 * keeps them dropped if a later redirect returns to the first origin.
 */
export async function fetchWithSafeRedirects(
  fetchImpl: FetchLike,
  url: string,
  init: { headers: Headers; signal: AbortSignal },
  configuredHeaders: Iterable<string>,
): Promise<Response> {
  const headers = new Headers(init.headers);
  let current = url;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchImpl(current, {
      method: "GET",
      headers,
      signal: init.signal,
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (redirects === MAX_REDIRECTS) {
      throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
    }
    const next = new URL(location, current);
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new Error(`unsupported redirect to a ${next.protocol} URL`);
    }
    if (next.origin !== new URL(current).origin) {
      for (const name of [...SENSITIVE_HEADERS, ...configuredHeaders]) {
        headers.delete(name);
      }
    }
    current = next.href;
  }
}
