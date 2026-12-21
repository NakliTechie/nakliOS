import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createCodeGraphStore,
  createNativeCodeGraphClient,
  CODEGRAPH_INDEX_PATH,
} from '../index.mjs';
import { createCodegraphCommands } from '../../rig/cli/cmds/codegraph.mjs';
import { registerSpannerCGCommands } from '../../ai/spannercg-commands.mjs';

test('native codegraph indexes JS, Python, Go, Rust and resolves cross-repo callers and impact', () => {
  const store = createCodeGraphStore();

  store.indexFiles([
    {
      path: 'sys/auth.mjs',
      content: [
        'export function verifyToken(tok) {',
        '  return tok.startsWith("ok_");',
        '}',
      ].join('\n'),
    },
    {
      path: 'apps/mail.mjs',
      content: [
        'import { verifyToken } from "../sys/auth.mjs";',
        'export function loadInbox(tok) {',
        '  if (!verifyToken(tok)) return [];',
        '  return ["msg1"];',
        '}',
      ].join('\n'),
    },
    {
      path: 'apps/mail.test.mjs',
      content: [
        'function testInbox() {',
        '  return loadInbox("ok_1");',
        '}',
      ].join('\n'),
    },
    {
      path: 'tools/helper.py',
      content: [
        'def parse_header(raw):',
        '    return raw.strip()',
        '',
        'def run_job(raw):',
        '    return parse_header(raw)',
      ].join('\n'),
    },
    {
      path: 'cmd/main.go',
      content: [
        'func greet(name string) string {',
        '  return name',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/lib.rs',
      content: [
        'pub fn compute_hash(x: u64) -> u64 {',
        '  x + 1',
        '}',
      ].join('\n'),
    },
  ], { repo: 'nakliOS' });

  // Second repo calling a symbol from nakliOS
  store.indexFiles([
    {
      path: 'src/app.ts',
      content: [
        'export function syncAll(tok: string) {',
        '  return loadInbox(tok);',
        '}',
      ].join('\n'),
    },
  ], { repo: 'Reckon', clearRepo: false });

  const stats = store.stats();
  assert.deepEqual(stats.repos, ['Reckon', 'nakliOS']);
  assert.ok(stats.nodeCount >= 7);
  assert.ok(stats.edgeCount >= 3);

  // Explore
  const ex = store.explore({ query: 'verifyToken' });
  assert.equal(ex.matches[0].name, 'verifyToken');
  assert.equal(ex.matches[0].file, 'sys/auth.mjs');

  // Exact source
  const src = store.node({ symbol: 'verifyToken' });
  assert.equal(src.count, 1);
  assert.match(src.nodes[0].source, /tok\.startsWith/);

  // Callers & callees
  assert.equal(store.callers({ symbol: 'verifyToken' }).entries[0].name, 'loadInbox');
  assert.equal(store.callees({ symbol: 'loadInbox' }).entries[0].name, 'verifyToken');
  assert.equal(store.callers({ symbol: 'parse_header' }).entries[0].name, 'run_job');

  // Cross-repo transitive blast radius (excluding tests by default)
  const impactNoTests = store.impact({ symbol: 'verifyToken', maxDepth: 3, includeTests: false });
  assert.deepEqual(impactNoTests.affectedRepos, ['Reckon', 'nakliOS']);
  assert.equal(impactNoTests.affectedSymbols.some((s) => s.name === 'syncAll'), true);
  assert.equal(impactNoTests.affectedSymbols.some((s) => s.name === 'testInbox'), false);

  const impactWithTests = store.impact({ symbol: 'verifyToken', maxDepth: 3, includeTests: true });
  assert.equal(impactWithTests.affectedSymbols.some((s) => s.name === 'testInbox'), true);

  // Serialize / deserialize round-trip
  const restored = createCodeGraphStore();
  restored.deserialize(store.serialize());
  assert.equal(restored.impact({ symbol: 'verifyToken', maxDepth: 3 }).affectedCount, impactNoTests.affectedCount);
});

test('Rig CLI `cg` command indexes, persists, and queries workspace with zero Docker', async () => {
  const files = new Map([
    ['src/core.mjs', 'export function helper() { return 42; }\n'],
    ['src/entry.mjs', 'export function main() { return helper(); }\n'],
  ]);

  const io = {
    async list(dir) {
      const norm = String(dir || '.').replace(/^\.\/?/, '').replace(/\/+$/, '');
      if (!norm || norm === '.') {
        return [{ name: 'src', path: 'src', type: 'dir' }];
      }
      if (norm === 'src') {
        return [
          { name: 'core.mjs', path: 'src/core.mjs', type: 'file', size: 40 },
          { name: 'entry.mjs', path: 'src/entry.mjs', type: 'file', size: 42 },
        ];
      }
      return [];
    },
    async readText(p) {
      const k = String(p).replace(/^\.?\//, '');
      if (!files.has(k)) throw new Error(`ENOENT: ${k}`);
      return files.get(k);
    },
    async writeText(p, text) {
      files.set(String(p).replace(/^\.?\//, ''), text);
    },
    async mkdir() {},
  };

  const { cg } = createCodegraphCommands(io);

  const idx = await cg(['index']);
  assert.equal(idx.code, 0);
  assert.match(idx.text, /Indexed 2 files/);
  assert.equal(files.has(CODEGRAPH_INDEX_PATH), true);

  const callers = await cg(['callers', 'helper', '--json']);
  assert.equal(callers.code, 0);
  assert.equal(JSON.parse(callers.text).entries[0].name, 'main');

  const impact = await cg(['impact', 'helper', '--depth', '2']);
  assert.equal(impact.code, 0);
  assert.match(impact.text, /main/);

  const nodeOut = await cg(['node', 'helper']);
  assert.equal(nodeOut.code, 0);
  assert.match(nodeOut.text, /return 42/);
});

test('createNativeCodeGraphClient wires directly into NakliOS common-rail commands', async () => {
  const store = createCodeGraphStore();
  store.indexFiles([
    { path: 'a.mjs', content: 'export function leaf() { return 1; }\n' },
    { path: 'b.mjs', content: 'export function root() { return leaf(); }\n' },
  ]);
  const client = createNativeCodeGraphClient({ getStore: async () => store });

  let registered = null;
  registerSpannerCGCommands({
    experimental_commands: {
      register(list) { registered = list; return list.length; },
    },
  }, client);

  const blastCmd = registered.find((c) => c.name === 'codegraph.blast_radius');
  const out = await blastCmd.handler({ symbol: 'leaf', maxDepth: 2 });
  assert.equal(out.ok, true);
  assert.equal(out.backend, 'native-browser');
  assert.equal(out.result.affectedSymbols[0].name, 'root');
});

test('extract indexes class methods, object-literal methods, and Go receiver methods', () => {
  const store = createCodeGraphStore();
  store.indexFiles([
    {
      path: 'sys/gate.mjs',
      content: 'export function gateAction(x) { return x; }\n',
    },
    {
      path: 'sys/middleware.mjs',
      content: [
        'export function makeMiddleware() {',
        '  return {',
        '    handle(point, ctx) {',
        '      return gateAction(ctx);',
        '    },',
        '    run: async (ctx) => {',
        '      return gateAction(ctx);',
        '    },',
        '  };',
        '}',
      ].join('\n'),
    },
    {
      path: 'sys/service.ts',
      content: [
        'export class Runner {',
        '  async execute(ctx: any) {',
        '    return gateAction(ctx);',
        '  }',
        '}',
      ].join('\n'),
    },
    {
      path: 'cmd/server.go',
      content: [
        'func (s *Server) HandleReq() {',
        '  gateAction(s)',
        '}',
      ].join('\n'),
    },
  ], { repo: 'nakliOS' });

  const imp = store.impact({ symbol: 'gateAction', maxDepth: 2 });
  const names = imp.affectedSymbols.map((s) => `${s.kind}:${s.name}`);
  assert.ok(names.includes('method:handle'), `expected method:handle in ${names}`);
  assert.ok(names.includes('method:run'), `expected method:run in ${names}`);
  assert.ok(names.includes('method:execute'), `expected method:execute in ${names}`);
  assert.ok(names.includes('method:HandleReq'), `expected method:HandleReq in ${names}`);
});
