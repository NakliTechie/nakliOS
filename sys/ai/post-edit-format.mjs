// Zero-prompt-bloat post-edit formatters & safe plugin metadata loading (codegraff pattern #3).
//
// 1. Formatters run deterministically AFTER verified file edits, without injecting
//    formatter instructions or prose into the system prompt.
// 2. Plugin metadata is parsed as static JSON/data without copying foreign directory
//    trees and with `autoRunHooks: false` enforced structurally.

function extOf(path) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(path || '').trim());
  return m ? m[1].toLowerCase() : '';
}

export function createFormatterRegistry(formatters = []) {
  const list = (Array.isArray(formatters) ? formatters : [])
    .filter((f) => f && typeof f.id === 'string' && typeof f.format === 'function')
    .map((f) => Object.freeze({
      id: f.id,
      extensions: Object.freeze((Array.isArray(f.extensions) ? f.extensions : []).map((e) => String(e).replace(/^\./, '').toLowerCase())),
      format: f.format,
    }));

  function forPath(path) {
    const ext = extOf(path);
    if (!ext) return [];
    return list.filter((f) => f.extensions.includes(ext));
  }

  return Object.freeze({
    list: Object.freeze(list),
    forPath,
  });
}

/**
 * Run matching post-edit formatters deterministically on a verified edit.
 * Never throws: if a formatter fails, original content is preserved and the error is recorded.
 */
export async function runPostEditFormatters({
  path,
  content,
  registry,
  verified = true,
} = {}) {
  const original = String(content ?? '');
  if (!verified || !registry || typeof registry.forPath !== 'function') {
    return { formatted: false, content: original, applied: [], errors: [] };
  }
  const matching = registry.forPath(path);
  if (matching.length === 0) {
    return { formatted: false, content: original, applied: [], errors: [] };
  }

  let current = original;
  const applied = [];
  const errors = [];

  for (const fmt of matching) {
    try {
      const next = await fmt.format(current, { path });
      if (typeof next === 'string' && next !== current) {
        current = next;
        applied.push(fmt.id);
      }
    } catch (err) {
      errors.push({ id: fmt.id, error: err?.message || String(err) });
    }
  }

  return {
    formatted: current !== original,
    content: current,
    applied,
    errors,
  };
}

const ALLOWED_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Load static plugin metadata safely:
 * - Parses JSON string or plain object only (no code evaluation, no tree copy).
 * - Strips/refuses hook auto-execution (`autoRunHooks: false` always).
 * - Rejects path traversal in declared entrypoints.
 */
export function loadSafePluginMetadata(rawManifest, { sourceRef = '' } = {}) {
  let obj = rawManifest;
  if (typeof rawManifest === 'string') {
    try {
      obj = JSON.parse(rawManifest);
    } catch (err) {
      return { ok: false, error: `Invalid plugin manifest JSON: ${err.message}` };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Plugin manifest must be a JSON object.' };
  }

  const id = String(obj.id || '').trim();
  if (!ALLOWED_ID_RE.test(id)) {
    return { ok: false, error: `Invalid plugin id "${id}".` };
  }

  const entry = obj.entry == null ? null : String(obj.entry).trim();
  if (entry && (entry.startsWith('/') || entry.includes('..') || entry.includes('\\'))) {
    return { ok: false, error: `Unsafe plugin entry path "${entry}".` };
  }

  const tools = Array.isArray(obj.tools)
    ? obj.tools.map((t) => String(t || '').trim()).filter(Boolean)
    : [];
  const permissions = Array.isArray(obj.permissions)
    ? obj.permissions.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const declaredHooks = Array.isArray(obj.hooks)
    ? obj.hooks.map((h) => String(h || '').trim()).filter(Boolean)
    : [];

  return {
    ok: true,
    metadata: Object.freeze({
      id,
      name: String(obj.name || id).trim(),
      version: String(obj.version || '0.0.0').trim(),
      description: String(obj.description || '').trim(),
      sourceRef: String(sourceRef || ''),
      entry,
      tools: Object.freeze(tools),
      permissions: Object.freeze(permissions),
      declaredHooks: Object.freeze(declaredHooks),
      autoRunHooks: false,
      copiedTree: false,
    }),
  };
}
