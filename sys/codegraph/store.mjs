// Browser-native property graph store for NakliOS CodeGraph (zero Docker, zero cloud).
// Replaces Spanner Omni's graph-table role for in-browser / single-user workspaces
// with indexed adjacency maps and serializable JSON persistence (.anvil/codegraph.json).

import { extractFileGraph } from './extract.mjs';

export const GRAPH_SCHEMA_VERSION = 1;

/** Fast deterministic 64-bit FNV-1a hex content hash (browser + Node, sync). */
export function contentHash(text) {
  const s = String(text ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}:${s.length}`;
}

function isTestPath(file) {
  return /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[A-Za-z0-9]+$/i.test(String(file || ''));
}

export function createCodeGraphStore() {
  const nodes = new Map();      // id -> node
  const byName = new Map();     // lowerName -> Set<id>
  const byFile = new Map();     // `${repo}::${file}` -> Set<id>
  const forward = new Map();    // fromId -> Map<toId, { kind, line }>
  const reverse = new Map();    // toId -> Map<fromId, { kind, line }>
  const rawCalls = [];          // [{ fromId, calleeName, line }]
  const imports = [];           // [{ repo, file, specifier, line }]
  const fileHashes = new Map(); // `${repo}::${file}` -> contentHash

  function addNode(node) {
    nodes.set(node.id, node);
    const key = node.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, new Set());
    byName.get(key).add(node.id);
    const fKey = `${node.repo}::${node.file}`;
    if (!byFile.has(fKey)) byFile.set(fKey, new Set());
    byFile.get(fKey).add(node.id);
  }

  function addEdge(fromId, toId, meta) {
    if (fromId === toId) return;
    if (!forward.has(fromId)) forward.set(fromId, new Map());
    if (!forward.get(fromId).has(toId)) forward.get(fromId).set(toId, meta);
    if (!reverse.has(toId)) reverse.set(toId, new Map());
    if (!reverse.get(toId).has(fromId)) reverse.get(toId).set(fromId, meta);
  }

  function rebuildEdges() {
    forward.clear();
    reverse.clear();
    for (const c of rawCalls) {
      if (!nodes.has(c.fromId)) continue;
      const targets = byName.get(c.calleeName.toLowerCase());
      if (!targets) continue;
      for (const toId of targets) {
        addEdge(c.fromId, toId, { kind: 'CALLS', line: c.line });
      }
    }
  }

  function removeFileData(repo, file) {
    const fKey = `${repo}::${file}`;
    const ids = byFile.get(fKey);
    if (ids) {
      for (const id of ids) {
        const n = nodes.get(id);
        if (n) byName.get(n.name.toLowerCase())?.delete(id);
        nodes.delete(id);
      }
      byFile.delete(fKey);
    }
    const prefix = `${repo}::${file}::`;
    for (let i = rawCalls.length - 1; i >= 0; i--) {
      if (rawCalls[i].fromId.startsWith(prefix)) rawCalls.splice(i, 1);
    }
    for (let i = imports.length - 1; i >= 0; i--) {
      if (imports[i].repo === repo && imports[i].file === file) imports.splice(i, 1);
    }
    fileHashes.delete(fKey);
  }

  function indexFiles(files = [], { repo = 'workspace', clearRepo = true } = {}) {
    if (clearRepo) {
      for (const [id, n] of [...nodes.entries()]) {
        if (n.repo === repo) {
          nodes.delete(id);
          byName.get(n.name.toLowerCase())?.delete(id);
          byFile.delete(`${n.repo}::${n.file}`);
          fileHashes.delete(`${n.repo}::${n.file}`);
        }
      }
      for (let i = rawCalls.length - 1; i >= 0; i--) {
        if (rawCalls[i].fromId.startsWith(`${repo}::`)) rawCalls.splice(i, 1);
      }
      for (let i = imports.length - 1; i >= 0; i--) {
        if (imports[i].repo === repo) imports.splice(i, 1);
      }
    }

    let indexedFiles = 0;
    for (const f of files) {
      if (!f || typeof f.path !== 'string') continue;
      const normFile = f.path.replace(/\\/g, '/').replace(/^\.?\//, '');
      const extracted = extractFileGraph(normFile, f.content, { repo });
      if (!extracted.language) continue;
      indexedFiles++;
      fileHashes.set(`${repo}::${normFile}`, contentHash(f.content));
      for (const n of extracted.nodes) addNode(n);
      for (const c of extracted.calls) rawCalls.push(c);
      for (const imp of extracted.imports) imports.push({ repo, ...imp });
    }
    rebuildEdges();
    return { repo, indexedFiles, ...stats() };
  }

  /**
   * Per-file content-hash incremental indexing (SpannerCG pattern):
   * - Unchanged files are skipped without re-parsing.
   * - Added/modified files replace only their own nodes/edges.
   * - Deleted files are pruned cleanly.
   */
  function indexFilesIncremental(files = [], { repo = 'workspace' } = {}) {
    const seenKeys = new Set();
    let updatedFiles = 0;
    let skippedFiles = 0;
    let removedFiles = 0;

    for (const f of files) {
      if (!f || typeof f.path !== 'string') continue;
      const normFile = f.path.replace(/\\/g, '/').replace(/^\.?\//, '');
      const fKey = `${repo}::${normFile}`;
      const hash = contentHash(f.content);
      seenKeys.add(fKey);

      if (fileHashes.get(fKey) === hash) {
        skippedFiles++;
        continue;
      }

      removeFileData(repo, normFile);
      const extracted = extractFileGraph(normFile, f.content, { repo });
      if (!extracted.language) continue;
      updatedFiles++;
      fileHashes.set(fKey, hash);
      for (const n of extracted.nodes) addNode(n);
      for (const c of extracted.calls) rawCalls.push(c);
      for (const imp of extracted.imports) imports.push({ repo, ...imp });
    }

    const repoPrefix = `${repo}::`;
    for (const fKey of [...fileHashes.keys()]) {
      if (fKey.startsWith(repoPrefix) && !seenKeys.has(fKey)) {
        const file = fKey.slice(repoPrefix.length);
        removeFileData(repo, file);
        removedFiles++;
      }
    }

    const dirty = updatedFiles > 0 || removedFiles > 0;
    if (dirty) rebuildEdges();
    return { repo, dirty, updatedFiles, skippedFiles, removedFiles, ...stats() };
  }

  function findMatchingNodes({ symbol, repo = '', file = '' } = {}) {
    const q = String(symbol || '').trim();
    if (!q) return [];
    const exactIds = byName.get(q.toLowerCase());
    let list = exactIds ? [...exactIds].map((id) => nodes.get(id)).filter(Boolean) : [];
    if (repo) list = list.filter((n) => n.repo === repo);
    if (file) list = list.filter((n) => n.file === file || n.file.endsWith(file));
    return list;
  }

  function explore({ query = '', repo = '', language = '', limit = 20 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const max = Math.max(1, Math.min(200, Number(limit) || 20));
    const terms = q.split(/\s+/).filter(Boolean);
    const scored = [];

    for (const n of nodes.values()) {
      if (repo && n.repo !== repo) continue;
      if (language && n.language !== language.toLowerCase()) continue;
      const nameLower = n.name.toLowerCase();
      const fileLower = n.file.toLowerCase();
      const sigLower = n.signature.toLowerCase();
      let score = 0;
      if (terms.length === 0) {
        score = 1;
      } else {
        let matched = true;
        for (const t of terms) {
          if (nameLower === t) score += 100;
          else if (nameLower.startsWith(t)) score += 60;
          else if (nameLower.includes(t)) score += 30;
          else if (fileLower.includes(t)) score += 15;
          else if (sigLower.includes(t)) score += 10;
          else { matched = false; break; }
        }
        if (!matched) continue;
      }
      scored.push({
        score,
        id: n.id,
        repo: n.repo,
        file: n.file,
        name: n.name,
        kind: n.kind,
        language: n.language,
        startLine: n.startLine,
        endLine: n.endLine,
        signature: n.signature,
      });
    }

    scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.startLine - b.startLine);
    return { query, totalMatches: scored.length, matches: scored.slice(0, max) };
  }

  function node({ symbol, repo = '', file = '' } = {}) {
    const matches = findMatchingNodes({ symbol, repo, file });
    return {
      symbol,
      count: matches.length,
      nodes: matches.map((n) => ({
        id: n.id,
        repo: n.repo,
        file: n.file,
        name: n.name,
        kind: n.kind,
        language: n.language,
        startLine: n.startLine,
        endLine: n.endLine,
        signature: n.signature,
        source: n.source,
      })),
    };
  }

  function directNeighbors(adjMap, { symbol, repo = '', limit = 50 } = {}) {
    const seeds = findMatchingNodes({ symbol, repo });
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    const results = [];
    const seen = new Set();

    for (const s of seeds) {
      const neighbors = adjMap.get(s.id);
      if (!neighbors) continue;
      for (const [otherId, meta] of neighbors.entries()) {
        if (seen.has(otherId)) continue;
        seen.add(otherId);
        const other = nodes.get(otherId);
        if (!other) continue;
        results.push({
          id: other.id,
          repo: other.repo,
          file: other.file,
          name: other.name,
          kind: other.kind,
          startLine: other.startLine,
          callLine: meta.line,
        });
      }
    }
    return { symbol, count: results.length, entries: results.slice(0, max) };
  }

  function callers(opts) {
    return directNeighbors(reverse, opts);
  }

  function callees(opts) {
    return directNeighbors(forward, opts);
  }

  function callPaths({ symbol, target = '', direction = 'callers', maxDepth = 3, repo = '' } = {}) {
    const depthCap = Math.max(1, Math.min(10, Number(maxDepth) || 3));
    if (direction === 'both') {
      return {
        symbol,
        direction: 'both',
        callers: callPaths({ symbol, target, direction: 'callers', maxDepth: depthCap, repo }),
        callees: callPaths({ symbol, target, direction: 'callees', maxDepth: depthCap, repo }),
      };
    }

    const adj = direction === 'callees' ? forward : reverse;
    const seeds = findMatchingNodes({ symbol, repo });
    const targetLower = String(target || '').trim().toLowerCase();
    const paths = [];
    const visited = new Set(seeds.map((s) => s.id));
    const queue = seeds.map((s) => ({ node: s, path: [s], depth: 0 }));

    while (queue.length > 0 && paths.length < 100) {
      const { node: cur, path, depth } = queue.shift();
      if (depth >= depthCap) continue;
      const neighbors = adj.get(cur.id);
      if (!neighbors) continue;
      for (const nextId of neighbors.keys()) {
        const nextNode = nodes.get(nextId);
        if (!nextNode) continue;
        const nextPath = [...path, nextNode];
        if (!targetLower || nextNode.name.toLowerCase() === targetLower) {
          paths.push(nextPath.map((n) => `${n.repo}:${n.file}:${n.name}:${n.startLine}`));
        }
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push({ node: nextNode, path: nextPath, depth: depth + 1 });
        }
      }
    }

    return { symbol, direction, maxDepth: depthCap, count: paths.length, paths };
  }

  function impact({ symbol, repo = '', maxDepth = 3, includeTests = false } = {}) {
    const depthCap = Math.max(1, Math.min(10, Number(maxDepth) || 3));
    const seeds = findMatchingNodes({ symbol, repo });
    const visited = new Set(seeds.map((s) => s.id));
    const queue = seeds.map((s) => ({ id: s.id, depth: 0 }));
    const affectedSymbols = [];
    const affectedFiles = new Set();
    const affectedRepos = new Set();

    while (queue.length > 0) {
      const { id, depth } = queue.shift();
      if (depth >= depthCap) continue;
      const callersMap = reverse.get(id);
      if (!callersMap) continue;
      for (const callerId of callersMap.keys()) {
        if (visited.has(callerId)) continue;
        visited.add(callerId);
        const caller = nodes.get(callerId);
        if (!caller) continue;
        if (!includeTests && isTestPath(caller.file)) continue;
        affectedSymbols.push({
          id: caller.id,
          repo: caller.repo,
          file: caller.file,
          name: caller.name,
          kind: caller.kind,
          startLine: caller.startLine,
          depth: depth + 1,
        });
        affectedFiles.add(`${caller.repo}:${caller.file}`);
        affectedRepos.add(caller.repo);
        queue.push({ id: callerId, depth: depth + 1 });
      }
    }

    return {
      symbol,
      maxDepth: depthCap,
      seedCount: seeds.length,
      affectedCount: affectedSymbols.length,
      affectedFiles: [...affectedFiles].sort(),
      affectedRepos: [...affectedRepos].sort(),
      affectedSymbols,
    };
  }

  function stats() {
    const repos = new Set();
    const files = new Set();
    let edgeCount = 0;
    for (const n of nodes.values()) {
      repos.add(n.repo);
      files.add(`${n.repo}::${n.file}`);
    }
    for (const m of forward.values()) edgeCount += m.size;
    return {
      schemaVersion: GRAPH_SCHEMA_VERSION,
      repos: [...repos].sort(),
      fileCount: files.size,
      nodeCount: nodes.size,
      edgeCount,
    };
  }

  function serialize() {
    return JSON.stringify({
      schemaVersion: GRAPH_SCHEMA_VERSION,
      nodes: [...nodes.values()],
      rawCalls,
      imports,
      fileHashes: Object.fromEntries(fileHashes.entries()),
    });
  }

  function deserialize(jsonText) {
    const data = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
    if (!data || data.schemaVersion !== GRAPH_SCHEMA_VERSION || !Array.isArray(data.nodes)) {
      throw new Error('Incompatible or malformed CodeGraph index.');
    }
    nodes.clear();
    byName.clear();
    byFile.clear();
    rawCalls.length = 0;
    imports.length = 0;
    fileHashes.clear();
    for (const n of data.nodes) addNode(n);
    for (const c of Array.isArray(data.rawCalls) ? data.rawCalls : []) rawCalls.push(c);
    for (const imp of Array.isArray(data.imports) ? data.imports : []) imports.push(imp);
    if (data.fileHashes && typeof data.fileHashes === 'object') {
      for (const [k, v] of Object.entries(data.fileHashes)) {
        if (typeof v === 'string') fileHashes.set(k, v);
      }
    }
    rebuildEdges();
    return stats();
  }

  return Object.freeze({
    indexFiles,
    indexFilesIncremental,
    explore,
    node,
    callers,
    callees,
    callPaths,
    impact,
    stats,
    serialize,
    deserialize,
  });
}
