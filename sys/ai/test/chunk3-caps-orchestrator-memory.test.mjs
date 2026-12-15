import test from 'node:test';
import assert from 'node:assert/strict';

import { runAgentLoop } from '../agent-loop.mjs';
import { isToolReplaySafe, planInterruptedToolRecovery } from '../tool-replay.mjs';
import { createSpendCapTracker } from '../spend-cap.mjs';
import { evaluateLanding, checkerRefusalStats } from '../checker-seat.mjs';
import {
  ORCHESTRATOR_AUDIT,
  terminateStalled,
  briefRunning,
  transferBestState,
  combineConfirmedChanges,
} from '../orchestrator-actions.mjs';
import { medianOfReruns, scoreFinalCandidate } from '../ablate.mjs';
import {
  containsCredentialShape,
  redactCredentials,
  canPromoteMemoryFromRun,
  canSupersedeFact,
} from '../memory-store.mjs';

test('agent-loop fires finishCheck on expect-misses stop path when scratch files exist', async () => {
  let step = 0;
  let finishCheckCalls = 0;
  const result = await runAgentLoop({
    messages: [{ role: 'user', content: 'check status' }],
    tools: [],
    expectMissStreak: 1,
    finishCheck: async () => {
      finishCheckCalls++;
      return '[coordination] Scratch file tmp/debug.txt was left behind; remove it before stopping.';
    },
    infer: async () => {
      step++;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'false', expect: 'exit 0' }) }],
          finishReason: 'tool_calls',
        };
      }
      return { content: 'Cleaned up tmp/debug.txt.', toolCalls: [], finishReason: 'stop' };
    },
    executeTool: async () => '[exit 1]\n',
  });

  assert.equal(finishCheckCalls, 1);
  assert.equal(result.stop, 'done');
  assert.ok(result.messages.some((m) => String(m.content).includes('tmp/debug.txt')));
});

test('tool-replay refuses to re-run non-safe interrupted tools and emits coordination notice', () => {
  assert.equal(isToolReplaySafe('read'), true);
  assert.equal(isToolReplaySafe('shell'), false);
  assert.equal(isToolReplaySafe('write'), false);
  assert.equal(isToolReplaySafe('custom_ro', { custom_ro: true }), true);
  assert.equal(isToolReplaySafe('read', { read: false }), false);

  const plan = planInterruptedToolRecovery([
    { callId: 'c1', name: 'read' },
    { callId: 'c2', name: 'write' },
    { callId: 'c3', name: 'shell' },
  ]);
  assert.equal(plan.replay.length, 1);
  assert.equal(plan.uncertain.length, 2);
  assert.match(plan.notice, /NOT re-run automatically/);
  assert.match(plan.notice, /write \(c2\)/);
});

test('spend-cap enforces both per-run and per-project daily USD limits', () => {
  let clock = Date.parse('2026-12-16T01:00:00Z');
  const tracker = createSpendCapTracker({ perRunUsd: 2.0, perProjectDailyUsd: 3.0, now: () => clock });

  assert.equal(tracker.checkBudget('proj-a', 'run-1', 1.5).allowed, true);
  tracker.recordSpend('proj-a', 'run-1', 1.5);

  const overRun = tracker.checkBudget('proj-a', 'run-1', 0.75);
  assert.equal(overRun.allowed, false);
  assert.equal(overRun.exceeded, 'run');

  // Second run same day hits daily cap
  tracker.recordSpend('proj-a', 'run-2', 1.2);
  const overDaily = tracker.checkBudget('proj-a', 'run-2', 0.5);
  assert.equal(overDaily.allowed, false);
  assert.equal(overDaily.exceeded, 'daily');

  // Next day resets daily cap
  clock = Date.parse('2026-12-17T01:00:00Z');
  assert.equal(tracker.checkBudget('proj-a', 'run-3', 1.0).allowed, true);
});

test('checker-seat allows review to refuse landing even on green gate and computes kill-line stats', () => {
  const refused = evaluateLanding({
    gateResult: { ok: true },
    reviewResult: { verdict: 'refuse', findings: ['src/a.mjs:12 — race condition'] },
  });
  assert.equal(refused.canLand, false);
  assert.equal(refused.reason, 'checker-refused');

  const approved = evaluateLanding({
    gateResult: { ok: true },
    reviewResult: { verdict: 'approve', findings: [] },
  });
  assert.equal(approved.canLand, true);

  const stats = checkerRefusalStats([
    { gateOk: true, checkerRefused: true, realDefect: true },
    { gateOk: true, checkerRefused: true, realDefect: false },
  ]);
  assert.equal(stats.caughtMissedDefects, 1);
  assert.equal(stats.killLineTriggered, false);
});

test('orchestrator-actions implements all 4 DuoDiscover actions and ablate computes median-of-reruns', () => {
  assert.equal(ORCHESTRATOR_AUDIT.addedSet.length, 4);

  let cancelled = false;
  const { terminated, active } = terminateStalled(
    [
      { id: 'c1', status: 'running', lastProgressAt: 0, cancel: () => { cancelled = true; } },
      { id: 'c2', status: 'running', lastProgressAt: 9500 },
    ],
    { now: 10000, staleMs: 5000 },
  );
  assert.equal(cancelled, true);
  assert.equal(terminated.length, 1);
  assert.equal(active.length, 1);

  const inbox = [];
  const briefed = briefRunning({ id: 'c2', status: 'running', inbox }, 'Focus on parser.mjs');
  assert.equal(briefed.delivered, true);
  assert.match(inbox[0].content, /Orchestrator brief/);

  const best = transferBestState([
    { id: 'c1', confirmed: true, score: 0.7, changes: { 'a.js': 'v1' } },
    { id: 'c2', confirmed: true, score: 0.95, changes: { 'a.js': 'v2' } },
  ]);
  assert.equal(best.transferred, true);
  assert.equal(best.sourceId, 'c2');

  const merged = combineConfirmedChanges([
    { id: 'c1', confirmed: true, changes: { 'a.js': 'A' } },
    { id: 'c2', confirmed: true, changes: { 'b.js': 'B' } },
  ]);
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.merged, { 'a.js': 'A', 'b.js': 'B' });

  const conflict = combineConfirmedChanges([
    { id: 'c1', confirmed: true, changes: { 'a.js': 'A1' } },
    { id: 'c2', confirmed: true, changes: { 'a.js': 'A2' } },
  ]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflicts.length, 1);

  // DuoDiscover median-of-reruns never reports max
  assert.equal(medianOfReruns([0.2, 0.9, 0.5]), 0.5);
  const scored = scoreFinalCandidate([{ score: 0.4 }, { score: 0.95 }, { score: 0.6 }]);
  assert.equal(scored.median, 0.6);
  assert.equal(scored.max, 0.95);
});

test('memory-store enforces Beacon success-first promotion, Loom credential redaction, and pin protection', () => {
  const secret = 'Use key sk-1234567890abcdef1234567890 for API calls';
  assert.equal(containsCredentialShape(secret), true);
  assert.equal(redactCredentials(secret), 'Use key [REDACTED_CREDENTIAL] for API calls');
  assert.equal(containsCredentialShape('Use npm test to verify.'), false);

  // Beacon: failed run cannot be promoted even with high secondary scores
  assert.equal(canPromoteMemoryFromRun({ taskSuccess: 0.0, scores: [1.0, 1.0, 1.0] }).allowed, false);
  assert.equal(canPromoteMemoryFromRun({ taskSuccess: 1.0, scores: [0.8, 0.7, 0.9] }).allowed, true);
  assert.equal(canPromoteMemoryFromRun({ taskSuccess: 0.6, scores: [0.4, 0.5, 0.5] }).allowed, false);

  // Loom: pinned fact cannot be superseded by agent, only by owner
  assert.equal(canSupersedeFact({ name: 'db-rule', pinned: true }, { byOwner: false }).allowed, false);
  assert.equal(canSupersedeFact({ name: 'db-rule', pinned: true }, { byOwner: true }).allowed, true);
  assert.equal(canSupersedeFact({ name: 'normal-fact', pinned: false }, { byOwner: false }).allowed, true);
});
