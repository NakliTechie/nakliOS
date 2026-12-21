// Workspace prompt-trust gate (SakanaCode pattern #3: TrustRequired).
//
// Refuses to load workspace/repo prompt, instruction, hook or skill files from an
// untrusted mounted folder until the owner explicitly grants trust for that workspace.
// Trust state lives in host/app state, never inside the workspace itself.

export const TRUST_STATES = Object.freeze(['untrusted', 'trusted']);

const PROMPT_FILE_PATTERNS = Object.freeze([
  /^agents\.md$/i,
  /^claude\.md$/i,
  /^gemini\.md$/i,
  /^\.anvil\/skills(?:\/|$)/i,
  /^\.anvil\/hooks\.json$/i,
  /^\.anvil\/procedural\.json$/i,
  /^\.anvil\/instructions\.md$/i,
]);

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
}

export function isWorkspacePromptFile(path) {
  const norm = normPath(path);
  if (!norm) return false;
  return PROMPT_FILE_PATTERNS.some((re) => re.test(norm));
}

export function normaliseTrustStore(raw) {
  const trusted = {};
  const src = raw && typeof raw === 'object' && raw.trusted && typeof raw.trusted === 'object'
    ? raw.trusted
    : {};
  for (const [id, entry] of Object.entries(src)) {
    if (!id || typeof id !== 'string') continue;
    if (entry === true) {
      trusted[id] = { trusted: true, at: 0, fingerprint: null };
    } else if (entry && typeof entry === 'object' && entry.trusted === true) {
      trusted[id] = {
        trusted: true,
        at: Number(entry.at) || 0,
        fingerprint: typeof entry.fingerprint === 'string' ? entry.fingerprint : null,
      };
    }
  }
  return { trusted };
}

export function isWorkspaceTrusted(store, workspaceId, { fingerprint = null } = {}) {
  const id = String(workspaceId || '').trim();
  if (!id) return false;
  const s = normaliseTrustStore(store);
  const entry = s.trusted[id];
  if (!entry || entry.trusted !== true) return false;
  if (entry.fingerprint && fingerprint && entry.fingerprint !== fingerprint) return false;
  return true;
}

export function grantWorkspaceTrust(store, workspaceId, { now = Date.now(), fingerprint = null } = {}) {
  const id = String(workspaceId || '').trim();
  const s = normaliseTrustStore(store);
  if (!id) return s;
  return {
    trusted: {
      ...s.trusted,
      [id]: { trusted: true, at: Number(now) || 0, fingerprint: fingerprint ? String(fingerprint) : null },
    },
  };
}

export function revokeWorkspaceTrust(store, workspaceId) {
  const id = String(workspaceId || '').trim();
  const s = normaliseTrustStore(store);
  const next = { ...s.trusted };
  delete next[id];
  return { trusted: next };
}

/**
 * Guard loading of workspace prompt/skill/hook files.
 * If the workspace is untrusted and any prompt-bearing files exist, refuses with
 * `{ allowed: false, code: 'TrustRequired', blockedFiles, reason }`.
 */
export function guardWorkspacePromptLoad(store, workspaceId, files = [], { fingerprint = null } = {}) {
  const id = String(workspaceId || '').trim();
  const promptFiles = (Array.isArray(files) ? files : [])
    .map(normPath)
    .filter(isWorkspacePromptFile);

  if (promptFiles.length === 0) {
    return { allowed: true, code: null, workspaceId: id, blockedFiles: [], reason: '' };
  }
  if (isWorkspaceTrusted(store, id, { fingerprint })) {
    return { allowed: true, code: null, workspaceId: id, blockedFiles: [], reason: '' };
  }
  return {
    allowed: false,
    code: 'TrustRequired',
    workspaceId: id,
    blockedFiles: promptFiles,
    reason: `Workspace "${id || '(unnamed)'}" is untrusted; explicit owner trust is required before loading ${promptFiles.length} prompt/skill file(s).`,
  };
}
