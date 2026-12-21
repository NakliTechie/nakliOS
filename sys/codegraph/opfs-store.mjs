// OPFS-backed incremental persistence for NakliOS CodeGraph (zero Docker, sovereign).
//
// Keeps the code-graph index in the browser's Origin Private File System under
// `.naklios-codegraph/<workspaceKey>/` so it never pollutes the user's git tree,
// and re-parses only files whose content hash changed since the last sync.

import { createCodeGraphStore, GRAPH_SCHEMA_VERSION } from './store.mjs';
import { walkWorkspaceFiles } from './index.mjs';

export const OPFS_ROOT_DIR = '.naklios-codegraph';
const MANIFEST_FILE = 'manifest.json';
const GRAPH_FILE = 'graph.json';

function safeKey(workspaceKey) {
  const s = String(workspaceKey || 'default').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
  return s || 'default';
}

function defaultGetDirectory() {
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    return navigator.storage.getDirectory();
  }
  return Promise.reject(new Error('OPFS (navigator.storage.getDirectory) is not available in this runtime.'));
}

async function readOpfsText(dirHandle, filename) {
  const fh = await dirHandle.getFileHandle(filename, { create: false });
  const file = await fh.getFile();
  return file.text();
}

async function writeOpfsText(dirHandle, filename, text) {
  const fh = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fh.createWritable();
  try {
    await writable.write(text);
  } finally {
    await writable.close();
  }
  return new TextEncoder().encode(text).length;
}

export function createOpfsCodeGraphPersistence({
  workspaceKey = 'default',
  getDirectory = defaultGetDirectory,
} = {}) {
  const key = safeKey(workspaceKey);

  async function workspaceDir(create = false) {
    const root = await getDirectory();
    const base = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create });
    return base.getDirectoryHandle(key, { create });
  }

  async function load(store = createCodeGraphStore()) {
    try {
      const dir = await workspaceDir(false);
      const raw = await readOpfsText(dir, GRAPH_FILE);
      const stats = store.deserialize(raw);
      return { loaded: true, store, stats };
    } catch {
      return { loaded: false, store, stats: store.stats() };
    }
  }

  async function save(store) {
    const dir = await workspaceDir(true);
    const payload = store.serialize();
    const bytes = await writeOpfsText(dir, GRAPH_FILE, payload);
    const manifest = JSON.stringify({
      schemaVersion: GRAPH_SCHEMA_VERSION,
      workspaceKey: key,
      stats: store.stats(),
      bytes,
      updatedAt: new Date().toISOString(),
    });
    await writeOpfsText(dir, MANIFEST_FILE, manifest);
    return { saved: true, workspaceKey: key, bytes };
  }

  /** Delete only this workspace's named files (never wipe unrelated OPFS entries). */
  async function clear() {
    const deleted = [];
    try {
      const dir = await workspaceDir(false);
      for (const name of [GRAPH_FILE, MANIFEST_FILE]) {
        try {
          await dir.removeEntry(name);
          deleted.push(`${OPFS_ROOT_DIR}/${key}/${name}`);
        } catch {
          // File did not exist
        }
      }
    } catch {
      // Workspace dir did not exist
    }
    return { deleted };
  }

  return Object.freeze({
    workspaceKey: key,
    load,
    save,
    clear,
  });
}

/**
 * Load existing OPFS graph (if any), walk workspace files, incrementally index only
 * changed/deleted files, and write back to OPFS only when the graph actually changed.
 */
export async function syncWorkspaceToOpfs({
  listDir,
  readFile,
  workspaceKey = 'default',
  repo = 'workspace',
  root = '.',
  maxFiles = 2000,
  getDirectory = defaultGetDirectory,
} = {}) {
  const persistence = createOpfsCodeGraphPersistence({ workspaceKey, getDirectory });
  const { loaded, store } = await persistence.load(createCodeGraphStore());
  const files = await walkWorkspaceFiles({ listDir, readFile, root, maxFiles });
  const summary = store.indexFilesIncremental(files, { repo });
  let saved = false;
  let bytes = 0;
  if (!loaded || summary.dirty) {
    const res = await persistence.save(store);
    saved = res.saved;
    bytes = res.bytes;
  }
  return { store, loaded, saved, bytes, summary };
}

/**
 * Persistence over NakliOS's own `naklios.fs` file transport (`read`, `write`, `delete`),
 * so the code graph automatically follows whichever backend the user chose in
 * Settings -> App storage (Browser OPFS, mounted Folder, or encrypted Crate).
 */
export function createNakliOSFsPersistence({ nakliosFs, workspaceKey = 'default' } = {}) {
  if (!nakliosFs || typeof nakliosFs.read !== 'function' || typeof nakliosFs.write !== 'function') {
    throw new Error('createNakliOSFsPersistence requires naklios.fs ({ read, write, delete? }).');
  }
  const key = safeKey(workspaceKey);
  const graphPath = `${OPFS_ROOT_DIR}/${key}/${GRAPH_FILE}`;
  const manifestPath = `${OPFS_ROOT_DIR}/${key}/${MANIFEST_FILE}`;

  async function load(store = createCodeGraphStore()) {
    try {
      const raw = await nakliosFs.read(graphPath);
      if (typeof raw !== 'string' || !raw.trim()) return { loaded: false, store, stats: store.stats() };
      const stats = store.deserialize(raw);
      return { loaded: true, store, stats };
    } catch {
      return { loaded: false, store, stats: store.stats() };
    }
  }

  async function save(store) {
    const payload = store.serialize();
    await nakliosFs.write(graphPath, payload);
    const bytes = new TextEncoder().encode(payload).length;
    const manifest = JSON.stringify({
      schemaVersion: GRAPH_SCHEMA_VERSION,
      workspaceKey: key,
      transport: 'naklios.fs',
      stats: store.stats(),
      bytes,
      updatedAt: new Date().toISOString(),
    });
    await nakliosFs.write(manifestPath, manifest);
    return { saved: true, workspaceKey: key, graphPath, bytes };
  }

  async function clear() {
    const deleted = [];
    if (typeof nakliosFs.delete === 'function') {
      for (const p of [graphPath, manifestPath]) {
        try {
          await nakliosFs.delete(p);
          deleted.push(p);
        } catch {
          // Not present
        }
      }
    }
    return { deleted };
  }

  return Object.freeze({
    workspaceKey: key,
    graphPath,
    manifestPath,
    load,
    save,
    clear,
  });
}

export async function syncWorkspaceViaNakliOSFs({
  nakliosFs,
  listDir,
  readFile,
  workspaceKey = 'default',
  repo = 'workspace',
  root = '.',
  maxFiles = 2000,
} = {}) {
  const persistence = createNakliOSFsPersistence({ nakliosFs, workspaceKey });
  const { loaded, store } = await persistence.load(createCodeGraphStore());
  const files = await walkWorkspaceFiles({ listDir, readFile, root, maxFiles });
  const summary = store.indexFilesIncremental(files, { repo });
  let saved = false;
  let bytes = 0;
  if (!loaded || summary.dirty) {
    const res = await persistence.save(store);
    saved = res.saved;
    bytes = res.bytes;
  }
  return { store, loaded, saved, bytes, summary, graphPath: persistence.graphPath };
}
