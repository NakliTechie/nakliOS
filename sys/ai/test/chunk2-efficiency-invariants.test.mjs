import test from 'node:test';
import assert from 'node:assert/strict';

import { createToolResultStore, readToolResultTool } from '../tool-result-handles.mjs';
import { createTurnLifecycleEmitter, verifyTurnTrace } from '../turn-lifecycle.mjs';
import { editTestUndoTool, runEditTestUndo } from '../edit-test-undo.mjs';
import { createFormatterRegistry, runPostEditFormatters, loadSafePluginMetadata } from '../post-edit-format.mjs';

test('tool-result-handles spills oversized output and pages slices without bloating inline context', () => {
  assert.equal(readToolResultTool().function.name, 'read_tool_result');
  const store = createToolResultStore({ maxInlineBytes: 200, maxInlineLines: 10, previewLines: 3 });

  const small = store.maybeSpill('read', 'line 1\nline 2');
  assert.equal(small.spilled, false);
  assert.equal(small.text, 'line 1\nline 2');

  const big = Array.from({ length: 50 }, (_, i) => `row-${i + 1}: payload`).join('\n');
  const spilled = store.maybeSpill('shell', big, { callId: 'c1' });
  assert.equal(spilled.spilled, true);
  assert.equal(spilled.handleId, 'tr_1');
  assert.equal(spilled.lines, 50);
  assert.match(spilled.text, /read_tool_result/);

  const page1 = store.readSlice('tr_1', { offset: 0, limit: 10 });
  assert.equal(page1.ok, true);
  assert.equal(page1.returned, 10);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextOffset, 10);

  const pageLast = store.readSlice('tr_1', { offset: 45, limit: 10 });
  assert.equal(pageLast.returned, 5);
  assert.equal(pageLast.hasMore, false);

  const byBytes = store.readSlice('tr_1', { offset: 0, limit: 20, mode: 'bytes' });
  assert.equal(byBytes.ok, true);
  assert.equal(byBytes.returned, 20);

  assert.equal(store.readSlice('tr_999').ok, false);
});

test('turn-lifecycle enforces exactly one TurnStarted and one terminal event with submission_id and agent_id', () => {
  const seen = [];
  const em = createTurnLifecycleEmitter({
    submissionId: 'sub-42',
    agentId: 'anvil-child-1',
    onEvent: (e) => seen.push(e),
    now: () => 1700000000000,
  });

  em.start({ prompt: 'fix bug' });
  em.start({ duplicate: true }); // ignored
  em.emit('ToolCall', { name: 'read' });
  em.complete({ stop: 'done' });
  em.abort('late-abort'); // ignored
  em.emit('LateEvent', {}); // ignored

  assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((e) => e.type), ['TurnStarted', 'ToolCall', 'TurnComplete']);
  assert.equal(verifyTurnTrace(seen).ok, true);

  // Verifier catches missing terminal event or extra events after terminal
  assert.equal(verifyTurnTrace(seen.slice(0, 2)).ok, false);
  assert.equal(verifyTurnTrace([...seen, { type: 'Leak', submission_id: 'sub-42', agent_id: 'anvil-child-1' }]).ok, false);
});

test('edit-test-undo commits on green check and restores every file on edit or check failure', async () => {
  assert.equal(editTestUndoTool().function.name, 'edit_and_verify');
  const fs = new Map([
    ['a.js', 'const x = 1;\n'],
    ['b.js', 'const y = 2;\n'],
  ]);
  const io = {
    readFile: async (p) => (fs.has(p) ? fs.get(p) : null),
    writeFile: async (p, c) => { fs.set(p, c); },
    removeFile: async (p) => { fs.delete(p); },
  };

  // Failing check rolls back all edited + newly created files
  const failed = await runEditTestUndo({
    ...io,
    edits: [
      { path: 'a.js', oldText: 'const x = 1;', newText: 'const x = 99;' },
      { path: 'c.js', newText: 'export const z = 3;\n', create: true },
    ],
    checkCommand: 'node --test',
    runCheck: async () => ({ exitCode: 1, output: 'test failed' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.equal(fs.get('a.js'), 'const x = 1;\n');
  assert.equal(fs.has('c.js'), false);

  // Passing check keeps edits
  const passed = await runEditTestUndo({
    ...io,
    edits: [
      { path: 'a.js', oldText: 'const x = 1;', newText: 'const x = 2;' },
      { path: 'b.js', oldText: 'const y = 2;', newText: 'const y = 3;' },
    ],
    checkCommand: 'node --test',
    runCheck: async () => ({ exitCode: 0, output: 'all pass' }),
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.rolledBack, false);
  assert.equal(fs.get('a.js'), 'const x = 2;\n');
  assert.equal(fs.get('b.js'), 'const y = 3;\n');
});

test('post-edit formatters run deterministically on verified edits and plugin metadata refuses unsafe paths/hooks', async () => {
  const registry = createFormatterRegistry([
    {
      id: 'trim-trailing',
      extensions: ['.js', 'mjs'],
      format: (src) => src.split('\n').map((l) => l.trimEnd()).join('\n'),
    },
  ]);

  const skipped = await runPostEditFormatters({ path: 'a.js', content: 'x  \n', registry, verified: false });
  assert.equal(skipped.formatted, false);
  assert.equal(skipped.content, 'x  \n');

  const formatted = await runPostEditFormatters({ path: 'a.mjs', content: 'const a = 1;   \n', registry, verified: true });
  assert.equal(formatted.formatted, true);
  assert.equal(formatted.content, 'const a = 1;\n');
  assert.deepEqual(formatted.applied, ['trim-trailing']);

  const okPlugin = loadSafePluginMetadata(JSON.stringify({
    id: 'my-linter',
    name: 'My Linter',
    version: '1.0.0',
    entry: 'index.mjs',
    tools: ['lint'],
    hooks: ['post_edit'],
  }), { sourceRef: 'local' });
  assert.equal(okPlugin.ok, true);
  assert.equal(okPlugin.metadata.autoRunHooks, false);
  assert.equal(okPlugin.metadata.copiedTree, false);

  const badPath = loadSafePluginMetadata({ id: 'evil', entry: '../escape.mjs' });
  assert.equal(badPath.ok, false);
});
