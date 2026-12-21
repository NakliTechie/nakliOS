import test from 'node:test';
import assert from 'node:assert/strict';

import { createCodeGraphStore } from '../store.mjs';
import {
  createOpfsCodeGraphPersistence,
  syncWorkspaceToOpfs,
  createNakliOSFsPersistence,
  syncWorkspaceViaNakliOSFs,
} from '../opfs-store.mjs';

function makeMockOpfs() {
  function makeDir() {
    const dirs = new Map();
    const files = new Map();
    return {
      async getDirectoryHandle(name, { create = false } = {}) {
        if (dirs.has(name)) return dirs.get(name);
        if (!create) throw new Error(`NotFoundError: dir ${name}`);
        const d = makeDir();
        dirs.set(name, d);
        return d;
      },
      async getFileHandle(name, { create = false } = {}) {
        if (!files.has(name) && !create) throw new Error(`NotFoundError: file ${name}`);
        if (!files.has(name)) files.set(name, '');
        return {
          async getFile() {
            const text = files.get(name);
            return { text: async () => text };
          },
          async createWritable() {
            let buf = '';
            return {
              async write(chunk) { buf += String(chunk); },
              async close() { files.set(name, buf); },
            };
          },
        };
      },
      async removeEntry(name) {
        if (files.delete(name) || dirs.delete(name)) return;
        throw new Error(`NotFoundError: ${name}`);
      },
    };
  }
  const root = makeDir();
  return async () => root;
}

test('indexFilesIncremental skips unchanged files, re-parses modified files, and prunes deleted files', () => {
  const store = createCodeGraphStore();
  const initial = [
    { path: 'a.mjs', content: 'export function alpha() { return 1; }\n' },
    { path: 'b.mjs', content: 'export function beta() { return alpha(); }\n' },
  ];

  const r1 = store.indexFilesIncremental(initial, { repo: 'proj' });
  assert.equal(r1.dirty, true);
  assert.equal(r1.updatedFiles, 2);
  assert.equal(r1.skippedFiles, 0);
  assert.equal(store.callers({ symbol: 'alpha' }).entries[0].name, 'beta');

  // Re-run with identical files -> 0 updated, 2 skipped, dirty = false
  const r2 = store.indexFilesIncremental(initial, { repo: 'proj' });
  assert.equal(r2.dirty, false);
  assert.equal(r2.updatedFiles, 0);
  assert.equal(r2.skippedFiles, 2);

  // Modify b.mjs and delete a.mjs
  const r3 = store.indexFilesIncremental([
    { path: 'b.mjs', content: 'export function beta() { return 2; }\n' },
  ], { repo: 'proj' });
  assert.equal(r3.dirty, true);
  assert.equal(r3.updatedFiles, 1);
  assert.equal(r3.removedFiles, 1);
  assert.equal(store.node({ symbol: 'alpha' }).count, 0);
  assert.equal(store.node({ symbol: 'beta' }).count, 1);
});

test('OPFS persistence saves, reloads, skips writes when clean, and clears by name', async () => {
  const getDirectory = makeMockOpfs();
  const wsFiles = new Map([
    ['src/a.mjs', 'export function leaf() { return 10; }\n'],
    ['src/b.mjs', 'export function top() { return leaf(); }\n'],
  ]);

  const io = {
    listDir: async (dir) => {
      const norm = String(dir || '.').replace(/^\.\/?/, '').replace(/\/+$/, '');
      if (!norm || norm === '.') return [{ name: 'src', path: 'src', type: 'dir' }];
      if (norm === 'src') {
        return [...wsFiles.keys()].map((p) => ({ name: p.slice(4), path: p, type: 'file', size: wsFiles.get(p).length }));
      }
      return [];
    },
    readFile: async (p) => wsFiles.get(String(p).replace(/^\.?\//, '')),
  };

  // First sync: cold OPFS -> builds and saves
  const s1 = await syncWorkspaceToOpfs({ ...io, workspaceKey: 'my-proj', repo: 'my-proj', getDirectory });
  assert.equal(s1.loaded, false);
  assert.equal(s1.saved, true);
  assert.equal(s1.summary.updatedFiles, 2);
  assert.equal(s1.store.impact({ symbol: 'leaf' }).affectedSymbols[0].name, 'top');

  // Second sync: unchanged files -> loads from OPFS and skips write
  const s2 = await syncWorkspaceToOpfs({ ...io, workspaceKey: 'my-proj', repo: 'my-proj', getDirectory });
  assert.equal(s2.loaded, true);
  assert.equal(s2.saved, false);
  assert.equal(s2.summary.skippedFiles, 2);
  assert.equal(s2.summary.updatedFiles, 0);

  // Edit one file -> incremental re-index of only 1 file and saves
  wsFiles.set('src/b.mjs', 'export function topRenamed() { return leaf(); }\n');
  const s3 = await syncWorkspaceToOpfs({ ...io, workspaceKey: 'my-proj', repo: 'my-proj', getDirectory });
  assert.equal(s3.loaded, true);
  assert.equal(s3.saved, true);
  assert.equal(s3.summary.updatedFiles, 1);
  assert.equal(s3.summary.skippedFiles, 1);
  assert.equal(s3.store.impact({ symbol: 'leaf' }).affectedSymbols[0].name, 'topRenamed');

  // Clear deletes only the named files for this workspace
  const p = createOpfsCodeGraphPersistence({ workspaceKey: 'my-proj', getDirectory });
  const cleared = await p.clear();
  assert.equal(cleared.deleted.length, 2);
  const afterClear = await p.load();
  assert.equal(afterClear.loaded, false);
});

test('NakliOS file transport (naklios.fs) persists, reloads incrementally, and clears by name', async () => {
  const hostStore = new Map();
  const nakliosFs = {
    read: async (p) => {
      if (!hostStore.has(p)) throw new Error(`ENOENT: ${p}`);
      return hostStore.get(p);
    },
    write: async (p, text) => { hostStore.set(p, text); },
    delete: async (p) => { hostStore.delete(p); },
  };
  const wsFiles = new Map([
    ['src/core.mjs', 'export function coreFn() { return 7; }\n'],
    ['src/ui.mjs', 'export function render() { return coreFn(); }\n'],
  ]);
  const io = {
    listDir: async (dir) => {
      const norm = String(dir || '.').replace(/^\.\/?/, '').replace(/\/+$/, '');
      if (!norm || norm === '.') return [{ name: 'src', path: 'src', type: 'dir' }];
      if (norm === 'src') {
        return [...wsFiles.keys()].map((p) => ({ name: p.slice(4), path: p, type: 'file', size: wsFiles.get(p).length }));
      }
      return [];
    },
    readFile: async (p) => wsFiles.get(String(p).replace(/^\.?\//, '')),
  };

  const s1 = await syncWorkspaceViaNakliOSFs({ nakliosFs, ...io, workspaceKey: 'proj-1', repo: 'proj-1' });
  assert.equal(s1.loaded, false);
  assert.equal(s1.saved, true);
  assert.equal(s1.store.impact({ symbol: 'coreFn' }).affectedSymbols[0].name, 'render');

  const s2 = await syncWorkspaceViaNakliOSFs({ nakliosFs, ...io, workspaceKey: 'proj-1', repo: 'proj-1' });
  assert.equal(s2.loaded, true);
  assert.equal(s2.saved, false);
  assert.equal(s2.summary.skippedFiles, 2);

  const p = createNakliOSFsPersistence({ nakliosFs, workspaceKey: 'proj-1' });
  const cleared = await p.clear();
  assert.equal(cleared.deleted.length, 2);
  assert.equal(hostStore.size, 0);
});
