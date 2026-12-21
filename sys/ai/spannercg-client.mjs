// Browser-safe client for the local Spanner Omni + SpannerCG loopback bridge.
//
// NakliOS stays sovereign and works identically when the local bridge or
// Spanner Omni (127.0.0.1:15000) is not running: every call fails cleanly
// with a typed `{ ok: false, code, error }` answer.

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:7462';
export const DEFAULT_OMNI_ADDR = '127.0.0.1:15000';
export const DEFAULT_TIMEOUT_MS = 15000;

function cleanBaseUrl(url) {
  const s = String(url || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, '');
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(s)) {
    throw new Error(`SpannerCG bridge URL must be loopback http://127.0.0.1 or http://localhost (got "${s}").`);
  }
  return s;
}

export function createSpannerCGClient({
  bridgeUrl = DEFAULT_BRIDGE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const baseUrl = cleanBaseUrl(bridgeUrl);
  const timeout = Math.max(500, Math.min(60000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  async function request(method, path, body = null) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, code: 'NO_FETCH', error: 'fetch is not available in this runtime.' };
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeout) : null;
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl?.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return {
          ok: false,
          code: data?.code || `HTTP_${res.status}`,
          error: data?.error || `SpannerCG bridge returned HTTP ${res.status}.`,
        };
      }
      return data && typeof data === 'object' ? data : { ok: true, result: data };
    } catch (err) {
      const aborted = err?.name === 'AbortError';
      return {
        ok: false,
        code: aborted ? 'TIMEOUT' : 'BRIDGE_UNREACHABLE',
        error: aborted
          ? `SpannerCG bridge timed out after ${timeout}ms.`
          : `SpannerCG local bridge (${baseUrl}) is unreachable. Start tools/spannercg-bridge/server.mjs.`,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return Object.freeze({
    bridgeUrl: baseUrl,
    health: () => request('GET', '/health'),
    explore: ({ query, repo = '', language = '', limit = 20 } = {}) =>
      request('POST', '/api/explore', { query: String(query || ''), repo, language, limit }),
    source: ({ symbol, repo = '', file = '' } = {}) =>
      request('POST', '/api/source', { symbol: String(symbol || ''), repo, file }),
    callPaths: ({ symbol, target = '', direction = 'callers', maxDepth = 3, repo = '' } = {}) =>
      request('POST', '/api/call-paths', { symbol: String(symbol || ''), target, direction, maxDepth, repo }),
    blastRadius: ({ symbol, repo = '', maxDepth = 3, includeTests = false } = {}) =>
      request('POST', '/api/blast-radius', { symbol: String(symbol || ''), repo, maxDepth, includeTests }),
  });
}
