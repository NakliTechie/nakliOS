// Strict turn-lifecycle protocol invariant (SakanaCode pattern #2).
//
// Every event carries `submission_id` and `agent_id`. Every turn emits
// exactly one `TurnStarted` followed by zero or more in-turn events and
// exactly one terminal event (`TurnComplete`, `TurnAborted`, or `Error`).

export const TERMINAL_TURN_EVENTS = Object.freeze([
  'TurnComplete',
  'TurnAborted',
  'Error',
]);

const TERMINAL_SET = new Set(TERMINAL_TURN_EVENTS);

export function createTurnLifecycleEmitter({
  submissionId,
  agentId = 'anvil',
  onEvent = null,
  now = () => Date.now(),
} = {}) {
  const subId = String(submissionId || `sub_${now()}_${Math.random().toString(36).slice(2, 8)}`);
  const agId = String(agentId || 'anvil');
  const history = [];
  let started = false;
  let terminated = false;
  let seq = 0;

  function record(type, payload = {}) {
    const evt = Object.freeze({
      type,
      submission_id: subId,
      agent_id: agId,
      seq: ++seq,
      at: now(),
      ...payload,
    });
    history.push(evt);
    if (typeof onEvent === 'function') onEvent(evt);
    return evt;
  }

  function start(payload = {}) {
    if (started) return null;
    started = true;
    return record('TurnStarted', payload);
  }

  function emit(type, payload = {}) {
    if (!started) start();
    if (terminated) return null;
    if (type === 'TurnStarted' || TERMINAL_SET.has(type)) {
      throw new Error(`Use start()/complete()/abort()/error() for lifecycle event "${type}".`);
    }
    return record(type, payload);
  }

  function finish(terminalType, payload = {}) {
    if (!started) start();
    if (terminated) return null;
    terminated = true;
    return record(terminalType, payload);
  }

  return Object.freeze({
    submissionId: subId,
    agentId: agId,
    start,
    emit,
    complete: (payload = {}) => finish('TurnComplete', payload),
    abort: (reason = 'aborted', payload = {}) => finish('TurnAborted', { reason: String(reason), ...payload }),
    error: (err, payload = {}) => finish('Error', { error: err?.message || String(err), ...payload }),
    events: () => [...history],
    isStarted: () => started,
    isTerminated: () => terminated,
  });
}

/**
 * Pure verifier for the strict turn-lifecycle invariant.
 * Returns `{ ok: boolean, errors: string[] }`.
 */
export function verifyTurnTrace(events) {
  const errors = [];
  if (!Array.isArray(events) || events.length === 0) {
    return { ok: false, errors: ['Trace is empty; expected TurnStarted and a terminal event.'] };
  }

  let subId = null;
  let agId = null;
  let startedCount = 0;
  let terminalCount = 0;
  let terminalIndex = -1;

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!e || typeof e !== 'object') {
      errors.push(`Event at index ${i} is not an object.`);
      continue;
    }
    if (!e.submission_id || typeof e.submission_id !== 'string') {
      errors.push(`Event ${i} (${e.type}) missing submission_id.`);
    } else if (subId === null) {
      subId = e.submission_id;
    } else if (e.submission_id !== subId) {
      errors.push(`Event ${i} submission_id mismatch: ${e.submission_id} !== ${subId}.`);
    }

    if (!e.agent_id || typeof e.agent_id !== 'string') {
      errors.push(`Event ${i} (${e.type}) missing agent_id.`);
    } else if (agId === null) {
      agId = e.agent_id;
    } else if (e.agent_id !== agId) {
      errors.push(`Event ${i} agent_id mismatch: ${e.agent_id} !== ${agId}.`);
    }

    if (e.type === 'TurnStarted') {
      startedCount++;
      if (i !== 0) errors.push(`TurnStarted appeared at index ${i} instead of 0.`);
    }
    if (TERMINAL_SET.has(e.type)) {
      terminalCount++;
      if (terminalIndex === -1) terminalIndex = i;
    }
  }

  if (startedCount !== 1) errors.push(`Expected exactly 1 TurnStarted, saw ${startedCount}.`);
  if (terminalCount !== 1) errors.push(`Expected exactly 1 terminal event, saw ${terminalCount}.`);
  if (terminalIndex !== -1 && terminalIndex !== events.length - 1) {
    errors.push(`Saw ${events.length - 1 - terminalIndex} event(s) after terminal event at index ${terminalIndex}.`);
  }

  return { ok: errors.length === 0, errors };
}
