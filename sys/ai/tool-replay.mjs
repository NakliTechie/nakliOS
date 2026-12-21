// Interrupted-tool replay safety (shared finding from fx, Pi Durable, eve, nanocode).
//
// Never re-run an interrupted tool call unless the tool is explicitly marked
// `replaySafe: true`. For any non-safe interrupted call, tell the model in a
// `[coordination]` notice that the call was interrupted and may have partly run.

export const DEFAULT_REPLAY_SAFE_TOOLS = Object.freeze([
  'read',
  'read_lines',
  'read_tool_result',
  'recall',
  'skill',
  'history',
  'context_remaining',
  'rail_search',
  'rail_describe',
]);

const DEFAULT_SAFE_SET = new Set(DEFAULT_REPLAY_SAFE_TOOLS);

/**
 * Check whether a tool may be re-executed automatically after an interruption.
 * `overrides` is an optional map `{ [toolName]: boolean }` where explicit `true`/`false`
 * overrides the default read-only table. Anything unknown fails closed (false).
 */
export function isToolReplaySafe(toolName, overrides = null) {
  const name = String(toolName || '').trim().toLowerCase();
  if (!name) return false;
  if (overrides && typeof overrides === 'object' && Object.prototype.hasOwnProperty.call(overrides, name)) {
    return overrides[name] === true;
  }
  return DEFAULT_SAFE_SET.has(name);
}

/**
 * Partition interrupted tool calls into `replay` (safe to re-run) and `uncertain`
 * (must NOT be re-run automatically; emit a coordination notice to the model).
 */
export function planInterruptedToolRecovery(interruptedCalls = [], overrides = null) {
  const replay = [];
  const uncertain = [];

  for (const call of Array.isArray(interruptedCalls) ? interruptedCalls : []) {
    if (!call || typeof call !== 'object') continue;
    const name = String(call.name || call.tool || '').trim();
    if (!name) continue;
    if (isToolReplaySafe(name, overrides)) {
      replay.push(call);
    } else {
      uncertain.push(call);
    }
  }

  let notice = null;
  if (uncertain.length > 0) {
    const names = uncertain.map((c) => c.callId ? `${c.name || c.tool} (${c.callId})` : (c.name || c.tool));
    notice =
      `[coordination] The previous run was interrupted while executing non-idempotent tool call(s): ${names.join(', ')}. ` +
      'These calls were NOT re-run automatically because they may have partly completed. ' +
      'Inspect workspace state before retrying or continuing.';
  }

  return { replay, uncertain, notice };
}
