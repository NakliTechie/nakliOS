#!/usr/bin/env node
// Local loopback HTTP/JSON bridge between NakliOS (browser) and Spanner Omni (127.0.0.1:15000) + SpannerCG.
//
// Security boundaries (matching tools/naklios-door):
//   - Listens ONLY on 127.0.0.1 (never 0.0.0.0).
//   - Allows CORS only for https://naklios.dev (plus loopback origins with --dev).
//   - Read-only code-graph queries only (explore, source, call-paths, blast-radius).
//   - Never writes to Spanner or executes arbitrary shell commands.

import http from 'node:http';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

export const DEFAULT_BRIDGE_PORT = 7462;
export const DEFAULT_OMNI_HOST = '127.0.0.1';
export const DEFAULT_OMNI_PORT = 15000;
const MAX_BODY_BYTES = 64 * 1024;

export function isOriginAllowed(origin, { dev = false } = {}) {
  if (!origin) return true; // non-browser CLI/curl call on loopback
  const o = String(origin).trim();
  if (o === 'https://naklios.dev') return true;
  if (dev && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(o)) return true;
  return false;
}

/** TCP reachability probe against the local Spanner Omni gRPC port (127.0.0.1:15000). */
export function probeTcp(host = DEFAULT_OMNI_HOST, port = DEFAULT_OMNI_PORT, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (reachable, error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable, host, port, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true, null));
    socket.once('timeout', () => done(false, `TCP probe timed out after ${timeoutMs}ms`));
    socket.once('error', (err) => done(false, err?.message || String(err)));
  });
}

/**
 * Default SpannerCG CLI adapter: invokes `@google-cloud/spannercg` in local Omni mode
 * (`SPANNER_EMULATOR_HOST=127.0.0.1:15000`) with strict argv (no shell interpolation).
 */
export function createCliRunner({
  bin = 'npx',
  baseArgs = ['-y', '@google-cloud/spannercg'],
  omniHost = DEFAULT_OMNI_HOST,
  omniPort = DEFAULT_OMNI_PORT,
  timeoutMs = 20000,
} = {}) {
  const env = {
    ...process.env,
    SPANNERCG_BACKEND: 'omni',
    SPANNER_OMNI_HOST: `${omniHost}:${omniPort}`,
    SPANNER_EMULATOR_HOST: `${omniHost}:${omniPort}`,
  };

  return async (operation, payload = {}) => {
    let args;
    switch (operation) {
      case 'explore':
        args = [...baseArgs, 'explore', '--json', '--query', String(payload.query || '')];
        if (payload.repo) args.push('--repo', String(payload.repo));
        if (payload.language) args.push('--language', String(payload.language));
        if (payload.limit) args.push('--limit', String(payload.limit));
        break;
      case 'source':
        args = [...baseArgs, 'source', '--json', '--symbol', String(payload.symbol || '')];
        if (payload.repo) args.push('--repo', String(payload.repo));
        if (payload.file) args.push('--file', String(payload.file));
        break;
      case 'call-paths':
        args = [...baseArgs, 'call-paths', '--json', '--symbol', String(payload.symbol || '')];
        if (payload.target) args.push('--target', String(payload.target));
        if (payload.direction) args.push('--direction', String(payload.direction));
        if (payload.maxDepth) args.push('--max-depth', String(payload.maxDepth));
        if (payload.repo) args.push('--repo', String(payload.repo));
        break;
      case 'blast-radius':
        args = [...baseArgs, 'blast-radius', '--json', '--symbol', String(payload.symbol || '')];
        if (payload.repo) args.push('--repo', String(payload.repo));
        if (payload.maxDepth) args.push('--max-depth', String(payload.maxDepth));
        if (payload.includeTests) args.push('--include-tests');
        break;
      default:
        throw new Error(`Unsupported SpannerCG operation "${operation}"`);
    }

    const { stdout } = await execFileAsync(bin, args, { env, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    try {
      return JSON.parse(stdout);
    } catch {
      return { raw: stdout.trim() };
    }
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

const ROUTES = Object.freeze({
  '/api/explore': { op: 'explore', required: 'query' },
  '/api/source': { op: 'source', required: 'symbol' },
  '/api/call-paths': { op: 'call-paths', required: 'symbol' },
  '/api/blast-radius': { op: 'blast-radius', required: 'symbol' },
});

export function createSpannerCGBridgeServer({
  dev = false,
  omniHost = DEFAULT_OMNI_HOST,
  omniPort = DEFAULT_OMNI_PORT,
  runner = createCliRunner({ omniHost, omniPort }),
  probe = () => probeTcp(omniHost, omniPort),
} = {}) {
  return http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    if (!isOriginAllowed(origin, { dev })) {
      return sendJson(res, 403, { ok: false, code: 'FORBIDDEN_ORIGIN', error: `Origin "${origin}" is not allowed.` });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin || 'https://naklios.dev',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Vary': 'Origin',
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      const omni = await probe();
      return sendJson(res, 200, {
        ok: true,
        bridge: 'spannercg-bridge',
        omni,
      }, origin);
    }

    const route = ROUTES[url.pathname];
    if (req.method !== 'POST' || !route) {
      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Unknown route ${req.method} ${url.pathname}` }, origin);
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, code: 'BAD_REQUEST', error: err.message }, origin);
    }

    if (!body || typeof body[route.required] !== 'string' || !body[route.required].trim()) {
      return sendJson(res, 400, { ok: false, code: 'MISSING_FIELD', error: `Missing required string field "${route.required}".` }, origin);
    }

    try {
      const result = await runner(route.op, body);
      return sendJson(res, 200, { ok: true, operation: route.op, result }, origin);
    } catch (err) {
      return sendJson(res, 502, {
        ok: false,
        code: 'SPANNERCG_ERROR',
        error: err?.message || String(err),
      }, origin);
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const dev = args.includes('--dev');
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) || DEFAULT_BRIDGE_PORT : DEFAULT_BRIDGE_PORT;
  const server = createSpannerCGBridgeServer({ dev });
  server.listen(port, '127.0.0.1', () => {
    console.log(`spannercg-bridge listening on http://127.0.0.1:${port} (omni=${DEFAULT_OMNI_HOST}:${DEFAULT_OMNI_PORT}, dev=${dev})`);
  });
}
