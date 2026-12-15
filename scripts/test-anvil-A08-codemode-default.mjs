// A08 paired code-mode default & bare-mode prompt footprint check (offline, zero paid calls).
//   node scripts/test-anvil-A08-codemode-default.mjs
import assert from 'node:assert/strict';
import { measurePromptFootprint, evaluateA08Pairs } from '../sys/ai/a08-codemode-bench.mjs';

const fp = measurePromptFootprint({ mode: 'code', verify: true, simple: false });
assert.ok(fp.standard.toolCount > fp.bare.toolCount, 'standard mode sends more tools than bare mode');
assert.ok(fp.standard.totalTokens > fp.bare.totalTokens, 'standard prompt+tools uses more tokens than bare mode');
assert.ok(fp.bare.systemTokens < 120, 'bare system prompt stays compact (<120 tokens)');
assert.ok(fp.savedTokens > 500, 'bare mode saves substantial prefix tokens');

// Case 1: frontier families benefit, 1.7B regresses -> model-specific default (on for frontier, off for 1.7B)
const split = evaluateA08Pairs([
  {
    family: 'deepseek',
    tier: 'frontier',
    off: [{ passed: true, calls: 12, tokens: 18000, costUsd: 0.04 }],
    on: [{ passed: true, calls: 6, tokens: 11000, costUsd: 0.02 }],
  },
  {
    family: 'anthropic',
    tier: 'frontier',
    off: [{ passed: true, calls: 10, tokens: 16000, costUsd: 0.12 }],
    on: [{ passed: true, calls: 5, tokens: 9500, costUsd: 0.06 }],
  },
  {
    family: 'lfm3-1.7b',
    tier: 'browser-1.7b',
    off: [{ passed: true, calls: 8, tokens: 6000, costUsd: 0 }],
    on: [{ passed: false, calls: 9, tokens: 7500, costUsd: 0 }],
  },
]);
assert.equal(split.killLineTriggered, false);
assert.equal(split.recommendation.frontierEndpoints, 'on');
assert.equal(split.recommendation.browser17b, 'off');

// Case 2: kill line triggers when only one frontier family improves
const kill = evaluateA08Pairs([
  {
    family: 'deepseek',
    tier: 'frontier',
    off: [{ passed: true, calls: 10, tokens: 15000, costUsd: 0.03 }],
    on: [{ passed: true, calls: 5, tokens: 9000, costUsd: 0.015 }],
  },
  {
    family: 'anthropic',
    tier: 'frontier',
    off: [{ passed: true, calls: 10, tokens: 15000, costUsd: 0.10 }],
    on: [{ passed: true, calls: 11, tokens: 16000, costUsd: 0.11 }],
  },
]);
assert.equal(kill.killLineTriggered, true);
assert.equal(kill.recommendation.frontierEndpoints, 'off');

console.log(
  `A08 footprint: standard=${fp.standard.totalTokens} tok (${fp.standard.toolCount} tools, sys=${fp.standard.systemTokens}, tools=${fp.standard.toolsTokens}) vs bare=${fp.bare.totalTokens} tok (saves ${fp.savedTokens} tok); paired evaluator OK`,
);
