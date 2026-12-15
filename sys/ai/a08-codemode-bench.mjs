// A08 paired benchmark & prompt/tool footprint audit (Freehand harness items).
//
// 1. Counts Anvil's current system prompt and tool-schema token footprint against
//    a trimmed "bare" prompt arm (~200 words, one shell tool) for frontier endpoints.
// 2. Evaluates paired A08 runs (scripts off vs. scripts on vs. bare arm) across
//    model families and the 1.7B browser default, applying the kill line:
//      "scripts do not cut calls or cost on both families".

import { systemMessage, runToolset } from './run-assembly.mjs';
import { estimateTokens, shellTool } from './agent-loop.mjs';

export const BARE_SYSTEM_PROMPT =
  'You are a coding agent working in a workspace rooted at /. ' +
  'Use the shell tool to inspect files, edit code, and run tests. ' +
  'Batch related commands into scripts when it cuts round trips. ' +
  'Stop as soon as the request is answered or verified, and end with a one-line summary.';

/** Count Anvil's current system prompt and tool definitions vs. bare mode. */
export function measurePromptFootprint({ mode = 'code', verify = true, simple = false } = {}) {
  const sysMsg = systemMessage({ mode });
  const tools = runToolset(mode, { verify, simple });
  const toolsJson = JSON.stringify(tools);

  const bareTools = [shellTool()];
  const bareToolsJson = JSON.stringify(bareTools);

  const standardSystemTokens = estimateTokens(sysMsg.content);
  const standardToolsTokens = estimateTokens(toolsJson);
  const bareSystemTokens = estimateTokens(BARE_SYSTEM_PROMPT);
  const bareToolsTokens = estimateTokens(bareToolsJson);

  return Object.freeze({
    standard: Object.freeze({
      toolCount: tools.length,
      systemChars: sysMsg.content.length,
      systemTokens: standardSystemTokens,
      toolsChars: toolsJson.length,
      toolsTokens: standardToolsTokens,
      totalTokens: standardSystemTokens + standardToolsTokens,
    }),
    bare: Object.freeze({
      toolCount: bareTools.length,
      systemChars: BARE_SYSTEM_PROMPT.length,
      systemTokens: bareSystemTokens,
      toolsChars: bareToolsJson.length,
      toolsTokens: bareToolsTokens,
      totalTokens: bareSystemTokens + bareToolsTokens,
    }),
    savedTokens: (standardSystemTokens + standardToolsTokens) - (bareSystemTokens + bareToolsTokens),
  });
}

function summarizeArm(runs) {
  const list = Array.isArray(runs) ? runs : [];
  if (!list.length) return { tasks: 0, passed: 0, passRate: 0, totalCalls: 0, totalTokens: 0, totalCostUsd: 0 };
  const passed = list.filter((r) => r.passed).length;
  const totalCalls = list.reduce((s, r) => s + (Number(r.calls) || 0), 0);
  const totalTokens = list.reduce((s, r) => s + (Number(r.tokens) || 0), 0);
  const totalCostUsd = list.reduce((s, r) => s + (Number(r.costUsd) || 0), 0);
  return {
    tasks: list.length,
    passed,
    passRate: passed / list.length,
    totalCalls,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
  };
}

/**
 * Evaluate A08 paired measurements across model families.
 * `pairs`: [{ family: string, tier: 'frontier'|'browser-1.7b', off: Run[], on: Run[], bare?: Run[] }]
 */
export function evaluateA08Pairs(pairs = []) {
  const families = (Array.isArray(pairs) ? pairs : []).map((p) => {
    const off = summarizeArm(p.off);
    const on = summarizeArm(p.on);
    const bare = p.bare ? summarizeArm(p.bare) : null;
    const cutsCalls = on.totalCalls < off.totalCalls;
    const cutsCost = on.totalCostUsd < off.totalCostUsd || on.totalTokens < off.totalTokens;
    const preservesPassRate = on.passRate >= off.passRate;
    return {
      family: p.family,
      tier: p.tier || 'frontier',
      off,
      on,
      bare,
      cutsCalls,
      cutsCost,
      preservesPassRate,
      helps: (cutsCalls || cutsCost) && preservesPassRate,
    };
  });

  const frontier = families.filter((f) => f.tier === 'frontier');
  const small = families.filter((f) => f.tier === 'browser-1.7b');

  // Kill line: scripts must cut calls or cost (without losing pass rate) on at least two frontier families.
  const frontierPassed = frontier.length >= 2 && frontier.every((f) => f.helps);
  const smallPassed = small.length > 0 && small.every((f) => f.helps);

  return {
    families,
    killLineTriggered: !frontierPassed,
    recommendation: {
      frontierEndpoints: frontierPassed ? 'on' : 'off',
      browser17b: smallPassed ? 'on' : 'off',
    },
  };
}
