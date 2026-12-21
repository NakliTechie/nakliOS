import test from 'node:test';
import assert from 'node:assert/strict';

import { validateInput } from '../../host/catalog.mjs';
import { createSpannerCGClient } from '../spannercg-client.mjs';
import {
  SPANNERCG_COMMANDS,
  registerSpannerCGCommands,
  spannerCGTools,
  createSpannerCGToolExecutor,
} from '../spannercg-commands.mjs';
import {
  buildCliInvocations,
  createSpannerCGBridgeServer,
  isOriginAllowed,
  probeTcp,
} from '../../../tools/spannercg-bridge/server.mjs';

test('SPANNERCG_COMMANDS schemas are valid under NakliOS catalog validateInput', () => {
  assert.equal(SPANNERCG_COMMANDS.length, 4);
  for (const cmd of SPANNERCG_COMMANDS) {
    assert.equal(cmd.scope, 'read');
    assert.equal(cmd.destructive, false);
  }
  assert.equal(validateInput(SPANNERCG_COMMANDS[0].input, { query: 'gateAction' }), null);
  assert.notEqual(validateInput(SPANNERCG_COMMANDS[0].input, {}), null);
  assert.equal(validateInput(SPANNERCG_COMMANDS[2].input, { symbol: 'gateAction', direction: 'callers', maxDepth: 2 }), null);
  assert.notEqual(validateInput(SPANNERCG_COMMANDS[2].input, { symbol: 'gateAction', direction: 'sideways' }), null);
  assert.equal(validateInput(SPANNERCG_COMMANDS[3].input, { symbol: 'gateAction', includeTests: true }), null);
});

test('origin allowlist enforces https://naklios.dev and loopback only in --dev mode', () => {
  assert.equal(isOriginAllowed('https://naklios.dev', { dev: false }), true);
  assert.equal(isOriginAllowed('https://evil.example', { dev: true }), false);
  assert.equal(isOriginAllowed('http://127.0.0.1:8947', { dev: false }), false);
  assert.equal(isOriginAllowed('http://127.0.0.1:8947', { dev: true }), true);
});

test('loopback bridge, SpannerCG client, rail registration, and Anvil tools work end-to-end', async () => {
  const calls = [];
  const server = createSpannerCGBridgeServer({
    dev: true,
    probe: async () => ({ reachable: true, host: '127.0.0.1', port: 15000, error: null }),
    runner: async (op, body) => {
      calls.push({ op, body });
      if (op === 'blast-radius') {
        return { symbol: body.symbol, affectedRepos: ['nakliOS', 'Reckon'], affectedFiles: 4 };
      }
      if (op === 'call-paths') {
        return { symbol: body.symbol, paths: [['apps/anvil/index.html', 'sys/ai/action-gate.mjs']] };
      }
      if (op === 'source') {
        return { symbol: body.symbol, file: 'sys/ai/action-gate.mjs', line: 229, source: 'export function gateAction(...)' };
      }
      return { matches: [{ symbol: body.query, repo: 'nakliOS' }] };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Foreign origin is rejected with 403
    const badRes = await fetch(`${baseUrl}/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(badRes.status, 403);

    const client = createSpannerCGClient({ bridgeUrl: baseUrl });
    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.omni.reachable, true);

    // Register commands via naklios.experimental_commands.register(list)
    let registeredList = null;
    registerSpannerCGCommands({
      experimental_commands: {
        register(list) {
          registeredList = list;
          return Promise.resolve({ count: list.length });
        },
      },
    }, client);

    assert.equal(registeredList.length, 4);
    const blastCmd = registeredList.find((c) => c.name === 'codegraph.blast_radius');
    assert.equal(typeof blastCmd.handler, 'function');
    const blast = await blastCmd.handler({ symbol: 'gateAction' });
    assert.equal(blast.ok, true);
    assert.deepEqual(blast.result.affectedRepos, ['nakliOS', 'Reckon']);

    // Anvil tool executor
    assert.equal(spannerCGTools().length, 4);
    const exec = createSpannerCGToolExecutor(client);
    const pathsJson = await exec('codegraph_call_paths', { symbol: 'gateAction', direction: 'callers' });
    const parsed = JSON.parse(pathsJson);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.paths.length, 1);

    // Rejects non-loopback bridge URL
    assert.throws(() => createSpannerCGClient({ bridgeUrl: 'https://remote.example' }), /loopback/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('probeTcp detects closed port cleanly', async () => {
  const closed = await probeTcp('127.0.0.1', 1, 200);
  assert.equal(closed.reachable, false);
});

test('buildCliInvocations emits verified @google-cloud/spannercg subcommands and flags', () => {
  const explore = buildCliInvocations('explore', { query: 'gateAction', repo: 'NakliTechie/nakliOS', limit: 3 }, ['spannercg']);
  assert.deepEqual(explore, [{ key: 'explore', args: ['spannercg', 'explore', 'gateAction', '--no-daemon', '--repo', 'NakliTechie/nakliOS', '--max-files', '3'] }]);

  const source = buildCliInvocations('source', { symbol: 'gateAction', repo: 'NakliTechie/nakliOS', file: 'sys/ai/action-gate.mjs' }, ['spannercg']);
  assert.deepEqual(source, [{ key: 'source', args: ['spannercg', 'node', 'gateAction', '--repo', 'NakliTechie/nakliOS', '--file', 'sys/ai/action-gate.mjs'] }]);

  const both = buildCliInvocations('call-paths', { symbol: 'gateAction', direction: 'both', repo: 'NakliTechie/nakliOS' }, ['spannercg']);
  assert.deepEqual(both, [
    { key: 'callers', args: ['spannercg', 'callers', 'gateAction', '--json', '--repo', 'NakliTechie/nakliOS'] },
    { key: 'callees', args: ['spannercg', 'callees', 'gateAction', '--json', '--repo', 'NakliTechie/nakliOS'] },
  ]);

  const impact = buildCliInvocations('blast-radius', { symbol: 'gateAction', repo: 'NakliTechie/nakliOS', maxDepth: 4 }, ['spannercg']);
  assert.deepEqual(impact, [{ key: 'impact', args: ['spannercg', 'impact', 'gateAction', '--json', '--repo', 'NakliTechie/nakliOS', '--depth', '4'] }]);
});
