// Orchestrator actions as a unified 4-action set (DuoDiscover arXiv:2610.17184 item 3).
//
// Audit of `sys/ai/subagents.mjs` (2026-12-16):
//   - Exists in subagents.mjs: parallel `dispatch`, per-child `clampSubagentBudget`,
//     `SUBAGENT_STALE_MS` constant, and conflict-free overlay merge.
//   - Missing as first-class orchestrator actions:
//       1. terminateStalled       (cancel stalled children past staleMs)
//       2. briefRunning           (send live coordination guidance to an active child)
//       3. transferBestState      (seed a new child from the best confirmed child's state)
//       4. combineConfirmedChanges (multi-parent merge of confirmed non-conflicting changes; I14a)
//
// DuoDiscover's ablation found removing any single action costs 0.63x–1.01x and the losses
// sum to more than the orchestrator's net gain, so all four are shipped together here.

import { SUBAGENT_STALE_MS } from './subagents.mjs';

export const ORCHESTRATOR_AUDIT = Object.freeze({
  checkedFile: 'sys/ai/subagents.mjs',
  existing: Object.freeze(['dispatch', 'clampSubagentBudget', 'SUBAGENT_STALE_MS', 'conflict-free-overlay-merge']),
  addedSet: Object.freeze(['terminateStalled', 'briefRunning', 'transferBestState', 'combineConfirmedChanges']),
});

/** 1. Terminate stalled running children whose last progress exceeds `staleMs`. */
export function terminateStalled(children = [], { now = Date.now(), staleMs = SUBAGENT_STALE_MS } = {}) {
  const terminated = [];
  const active = [];

  for (const child of Array.isArray(children) ? children : []) {
    if (!child || typeof child !== 'object') continue;
    if (child.status !== 'running') {
      active.push(child);
      continue;
    }
    const lastAt = Number(child.lastProgressAt ?? child.startedAt ?? now);
    if (now - lastAt >= staleMs) {
      if (typeof child.cancel === 'function') child.cancel('stalled');
      terminated.push({ ...child, status: 'terminated', stopReason: 'stalled', terminatedAt: now });
    } else {
      active.push(child);
    }
  }
  return { terminated, active };
}

/** 2. Brief a running child with a structured coordination update. */
export function briefRunning(child, guidance, { now = Date.now() } = {}) {
  if (!child || child.status !== 'running') {
    return { delivered: false, reason: 'Child is not running.' };
  }
  const text = String(guidance || '').trim();
  if (!text) return { delivered: false, reason: 'Guidance text is empty.' };
  const note = { role: 'user', content: `[coordination] Orchestrator brief: ${text}`, at: now };
  if (typeof child.enqueueMessage === 'function') {
    child.enqueueMessage(note);
  } else if (Array.isArray(child.inbox)) {
    child.inbox.push(note);
  }
  return { delivered: true, note };
}

/** 3. Transfer the best confirmed child's state/files to seed a new child. */
export function transferBestState(children = [], { minScore = 0 } = {}) {
  const eligible = (Array.isArray(children) ? children : [])
    .filter((c) => c && c.confirmed === true && Number.isFinite(Number(c.score)) && Number(c.score) >= minScore)
    .sort((a, b) => Number(b.score) - Number(a.score));

  if (eligible.length === 0) {
    return { transferred: false, sourceId: null, files: {}, summary: '' };
  }
  const best = eligible[0];
  return {
    transferred: true,
    sourceId: best.id || null,
    score: Number(best.score),
    files: best.changes && typeof best.changes === 'object' ? { ...best.changes } : {},
    summary: String(best.summary || ''),
  };
}

/**
 * 4. Combine several confirmed children's changes (multi-parent merge, I14a).
 * Non-conflicting file writes merge cleanly; conflicting paths are held and reported
 * unless both children wrote byte-identical content.
 */
export function combineConfirmedChanges(children = []) {
  const confirmed = (Array.isArray(children) ? children : []).filter((c) => c && c.confirmed === true);
  const merged = {};
  const owners = new Map(); // path -> { childId, content }
  const conflicts = [];
  const sources = [];

  for (const child of confirmed) {
    const id = String(child.id || 'child');
    const changes = child.changes && typeof child.changes === 'object' ? child.changes : {};
    let contributed = false;

    for (const [path, content] of Object.entries(changes)) {
      if (!owners.has(path)) {
        owners.set(path, { childId: id, content });
        merged[path] = content;
        contributed = true;
      } else {
        const prev = owners.get(path);
        if (prev.content !== content) {
          delete merged[path];
          conflicts.push({ path, children: [prev.childId, id] });
        }
      }
    }
    if (contributed) sources.push(id);
  }

  return {
    ok: conflicts.length === 0,
    merged,
    conflicts,
    sources,
  };
}
