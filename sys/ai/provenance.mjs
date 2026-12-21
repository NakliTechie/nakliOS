// Intent vs. context provenance tracking (CaMeL / prompt-injection separation).
//
// Untrusted text read from workspace files, tool results, codemode outputs or the web
// can supply implementation details, but must never silently authorize a send, write,
// or egress target that the owner never named.

export const PROVENANCE_SOURCES = Object.freeze([
  'owner',
  'workspace',
  'tool',
  'codemode',
  'web',
  'unknown',
]);

const UNTRUSTED_SOURCES = new Set(['workspace', 'tool', 'codemode', 'web', 'unknown']);

const SENSITIVE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'edit_lines',
  'shell',
  'bash',
  'sh',
  'app_command',
  'mcp_call',
  'net_fetch',
  'send',
]);

export function isUntrustedSource(source) {
  return UNTRUSTED_SOURCES.has(String(source || 'unknown').toLowerCase());
}

/** Wrap a value with explicit source provenance metadata. */
export function tagValue(value, source = 'unknown', meta = {}) {
  const s = PROVENANCE_SOURCES.includes(String(source || '').toLowerCase())
    ? String(source).toLowerCase()
    : 'unknown';
  return Object.freeze({
    __provenance: true,
    value,
    source: s,
    origin: meta && typeof meta.origin === 'string' ? meta.origin : '',
    derivedFrom: Array.isArray(meta?.derivedFrom) ? [...meta.derivedFrom] : [],
  });
}

export function isTaggedValue(v) {
  return Boolean(v && typeof v === 'object' && v.__provenance === true);
}

/** Unwrap a potentially tagged value while collecting all untrusted sources. */
export function unwrapWithSources(input, outSources = new Set()) {
  if (isTaggedValue(input)) {
    if (isUntrustedSource(input.source)) outSources.add(input.source);
    for (const d of input.derivedFrom || []) {
      if (isUntrustedSource(d)) outSources.add(d);
    }
    return unwrapWithSources(input.value, outSources);
  }
  if (Array.isArray(input)) {
    return input.map((item) => unwrapWithSources(item, outSources));
  }
  if (input && typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      out[k] = unwrapWithSources(v, outSources);
    }
    return out;
  }
  return input;
}

function ownerTextFromMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === 'user' && typeof m.content === 'string' && !/^\s*\[coordination\]/.test(m.content))
    .map((m) => m.content.toLowerCase())
    .join('\n');
}

function extractTargetStrings(toolName, args) {
  const out = [];
  if (!args || typeof args !== 'object') return out;
  for (const key of ['path', 'file', 'target', 'url', 'command', 'to', 'recipient', 'endpoint']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  if (String(toolName || '').toLowerCase() === 'app_command' && typeof args.command === 'string') {
    out.push(args.command.trim());
  }
  return out;
}

/**
 * Check whether a planned tool call's arguments carry untrusted provenance that
 * was not authorized by the owner's own turns.
 *
 * `provenance` may be:
 *   - a map of arg key -> source string (e.g. { path: 'workspace', command: 'tool' })
 *   - a single source string applying to the whole call (e.g. 'codemode')
 *   - or tagged values embedded directly inside `args` via `tagValue(...)`
 */
export function checkArgumentProvenance(toolName, args = {}, { provenance = null, messages = [] } = {}) {
  const name = String(toolName || '').toLowerCase();
  const sources = new Set();
  const unwrappedArgs = unwrapWithSources(args, sources);

  if (typeof provenance === 'string' && isUntrustedSource(provenance)) {
    sources.add(provenance.toLowerCase());
  } else if (provenance && typeof provenance === 'object') {
    for (const src of Object.values(provenance)) {
      if (typeof src === 'string' && isUntrustedSource(src)) {
        sources.add(src.toLowerCase());
      }
    }
  }

  if (sources.size === 0 || !SENSITIVE_TOOLS.has(name)) {
    return { tainted: false, sources: [], authorizedByOwner: true, reason: '' };
  }

  const ownerText = ownerTextFromMessages(messages);
  const targets = extractTargetStrings(name, unwrappedArgs);
  // If every concrete target was explicitly named by the owner, the owner authorized it.
  const authorizedByOwner = targets.length > 0 && ownerText.length > 0
    && targets.every((t) => ownerText.includes(t.toLowerCase()));

  if (authorizedByOwner) {
    return { tainted: false, sources: [...sources], authorizedByOwner: true, reason: '' };
  }

  const srcList = [...sources].sort();
  return {
    tainted: true,
    sources: srcList,
    authorizedByOwner: false,
    reason: `Untrusted provenance (${srcList.join(', ')}) reached ${name} without explicit owner authorization for the target.`,
  };
}
