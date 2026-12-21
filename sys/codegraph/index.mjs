// Browser-native CodeGraph workspace indexer & client adapter (zero Docker).
//
// Walks a mounted NakliOS workspace via injected fileops (`listDir`, `readFile`),
// persists the graph to `.anvil/codegraph.json`, and exposes the exact same client
// interface as `sys/ai/spannercg-client.mjs` (`health`, `explore`, `source`,
// `callPaths`, `blastRadius`) so NakliOS rail commands and Anvil tools work natively.

import { languageForPath } from './extract.mjs';
import { createCodeGraphStore } from './store.mjs';

export const CODEGRAPH_INDEX_PATH = '.anvil/codegraph.json';
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', '__pycache__', '.next', '.cache']);
const MAX_FILE_BYTES = 512 * 1024;

export async function walkWorkspaceFiles({
  listDir,
  readFile,
  root = '.',
  maxFiles = 2000,
} = {}) {
  const out = [];
  const queue = [String(root || '.').replace(/\/+$/, '') || '.'];

  while (queue.length > 0 && out.length < maxFiles) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await listDir(dir);
    } catch {
      continue;
    }
    for (const entry of Array.isArray(entries) ? entries : []) {
      const name = String(entry?.name || '');
      if (!name) continue;
      if (entry.type === 'dir') {
        if (IGNORED_DIRS.has(name)) continue;
        const nextDir = entry.path ? String(entry.path) : (dir === '.' ? name : `${dir}/${name}`);
        queue.push(nextDir);
      } else {
        const filePath = entry.path ? String(entry.path) : (dir === '.' ? name : `${dir}/${name}`);
        if (!languageForPath(filePath)) continue;
        if (Number(entry.size) > MAX_FILE_BYTES) continue;
        try {
          const content = await readFile(filePath);
          if (typeof content === 'string' && content.length <= MAX_FILE_BYTES) {
            out.push({ path: filePath.replace(/^\.?\//, ''), content });
            if (out.length >= maxFiles) break;
          }
        } catch {
          // Skip unreadable files cleanly
        }
      }
    }
  }
  return out;
}

export async function indexWorkspace({
  listDir,
  readFile,
  writeFile = null,
  root = '.',
  repo = 'workspace',
  maxFiles = 2000,
  store = createCodeGraphStore(),
} = {}) {
  const files = await walkWorkspaceFiles({ listDir, readFile, root, maxFiles });
  const summary = store.indexFiles(files, { repo, clearRepo: true });
  let persisted = false;
  if (typeof writeFile === 'function') {
    try {
      await writeFile(CODEGRAPH_INDEX_PATH, store.serialize());
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  return { store, summary, persisted, indexPath: CODEGRAPH_INDEX_PATH };
}

export async function loadOrIndexWorkspace({
  listDir,
  readFile,
  writeFile = null,
  root = '.',
  repo = 'workspace',
  maxFiles = 2000,
} = {}) {
  const store = createCodeGraphStore();
  try {
    const saved = await readFile(CODEGRAPH_INDEX_PATH);
    if (typeof saved === 'string' && saved.trim()) {
      store.deserialize(saved);
      return { store, fromCache: true, summary: store.stats() };
    }
  } catch {
    // No saved index yet — build fresh
  }
  const built = await indexWorkspace({ listDir, readFile, writeFile, root, repo, maxFiles, store });
  return { store: built.store, fromCache: false, summary: built.summary, persisted: built.persisted };
}

/**
 * Browser-native client matching the SpannerCG client interface (`health`, `explore`,
 * `source`, `callPaths`, `blastRadius`) with zero Docker and zero network calls.
 */
export function createNativeCodeGraphClient({ getStore }) {
  if (typeof getStore !== 'function') {
    throw new Error('createNativeCodeGraphClient requires a getStore() function.');
  }
  return Object.freeze({
    backend: 'native-browser',
    health: async () => {
      const store = await getStore();
      return { ok: true, backend: 'native-browser', stats: store.stats() };
    },
    explore: async (args = {}) => {
      const store = await getStore();
      return { ok: true, backend: 'native-browser', result: store.explore(args) };
    },
    source: async (args = {}) => {
      const store = await getStore();
      return { ok: true, backend: 'native-browser', result: store.node(args) };
    },
    callPaths: async (args = {}) => {
      const store = await getStore();
      return { ok: true, backend: 'native-browser', result: store.callPaths(args) };
    },
    blastRadius: async (args = {}) => {
      const store = await getStore();
      return { ok: true, backend: 'native-browser', result: store.impact(args) };
    },
  });
}

export { createCodeGraphStore };
export {
  createOpfsCodeGraphPersistence,
  syncWorkspaceToOpfs,
  createNakliOSFsPersistence,
  syncWorkspaceViaNakliOSFs,
  OPFS_ROOT_DIR,
} from './opfs-store.mjs';
