// Declarative, host-applied middleware contract (SakanaCode pattern #1).
//
// 7 typed lifecycle points returning a closed union of 14 declarative actions,
// gated by per-module ManifestPermissions (`middleware_actions` allowlist) and
// ManifestLimits (`timeout_ms`, `memory_mb`, `max_output_bytes`).
//
// Modules return declarative action intents; the host validates permissions and
// limits and applies every state mutation deterministically.

import { gateAction } from './action-gate.mjs';
import { evaluateHardPolicy } from './hard-policy.mjs';

export const MIDDLEWARE_POINTS = Object.freeze([
  'turn.start',
  'turn.end',
  'turn.cancel',
  'model.before_call',
  'model.after_response',
  'tool.before_execute',
  'tool.after_execute',
]);

export const MIDDLEWARE_ACTIONS = Object.freeze([
  'Continue',
  'ToolDecision',
  'ToolInputRewrite',
  'ToolResultRewrite',
  'ToolMediaRedact',
  'ToolShortCircuit',
  'ModelSystemAppend',
  'ModelMessageAppend',
  'ModelTemperatureSet',
  'ModelMaxTokensSet',
  'TurnAbort',
  'TurnMetadataSet',
  'EmitNotice',
  'AuditRecord',
]);

const POINT_SET = new Set(MIDDLEWARE_POINTS);
const ACTION_SET = new Set(MIDDLEWARE_ACTIONS);

const DEFAULT_LIMITS = Object.freeze({
  timeout_ms: 5000,
  memory_mb: 64,
  max_output_bytes: 256 * 1024,
});

const DECISION_RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });

function byteLength(val) {
  try {
    const s = typeof val === 'string' ? val : JSON.stringify(val ?? '');
    return new TextEncoder().encode(s).length;
  } catch {
    return 0;
  }
}

export function normaliseManifest(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id || typeof raw.id !== 'string') {
    throw new Error('Middleware manifest requires a non-empty string id.');
  }
  const points = Array.isArray(raw.points) ? raw.points.filter((p) => POINT_SET.has(p)) : [...MIDDLEWARE_POINTS];
  const permsSrc = raw.permissions && typeof raw.permissions === 'object' ? raw.permissions : {};
  const allowedActions = Array.isArray(permsSrc.middleware_actions)
    ? permsSrc.middleware_actions.filter((a) => ACTION_SET.has(a))
    : ['Continue'];
  const limSrc = raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  const limits = Object.freeze({
    timeout_ms: Math.max(10, Math.min(60000, Number(limSrc.timeout_ms) || DEFAULT_LIMITS.timeout_ms)),
    memory_mb: Math.max(1, Math.min(1024, Number(limSrc.memory_mb) || DEFAULT_LIMITS.memory_mb)),
    max_output_bytes: Math.max(1024, Math.min(4 * 1024 * 1024, Number(limSrc.max_output_bytes) || DEFAULT_LIMITS.max_output_bytes)),
  });
  return Object.freeze({
    id: raw.id,
    points: Object.freeze(points),
    permissions: Object.freeze({
      middleware_actions: Object.freeze([...new Set(allowedActions)]),
    }),
    limits,
  });
}

async function callWithTimeout(fn, payload, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(payload)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Middleware timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create a host-applied middleware runner.
 * Each module is `{ manifest: { id, points?, permissions: { middleware_actions }, limits? }, handle(point, ctx) }`.
 */
export function createMiddlewareRunner(modules = []) {
  const registered = (Array.isArray(modules) ? modules : []).map((mod) => {
    if (!mod || typeof mod.handle !== 'function') {
      throw new Error('Middleware module requires a handle(point, ctx) function.');
    }
    const manifest = normaliseManifest(mod.manifest);
    return {
      manifest,
      allowSet: new Set(manifest.permissions.middleware_actions),
      pointSet: new Set(manifest.points),
      handle: mod.handle,
    };
  });

  async function run(point, initialState = {}) {
    if (!POINT_SET.has(point)) {
      throw new Error(`Unknown middleware point: "${point}"`);
    }
    const state = {
      ...initialState,
      toolDecision: null,     // { decision: 'allow'|'ask'|'deny', reason, by }
      shortCircuit: null,     // { output, by }
      systemAppends: [],
      messageAppends: [],
      temperature: initialState.temperature,
      maxTokens: initialState.maxTokens,
      aborted: false,
      abortReason: null,
      metadata: { ...(initialState.metadata || {}) },
      notices: [],
      audits: [],
      violations: [],
    };

    for (const mod of registered) {
      if (!mod.pointSet.has(point)) continue;
      let rawActions;
      try {
        rawActions = await callWithTimeout(
          () => mod.handle(point, Object.freeze({ ...state })),
          null,
          mod.manifest.limits.timeout_ms,
        );
      } catch (err) {
        state.violations.push({ moduleId: mod.manifest.id, error: err?.message || String(err) });
        if (point === 'tool.before_execute') {
          state.toolDecision = { decision: 'deny', reason: `Middleware "${mod.manifest.id}" failed closed: ${err?.message || err}`, by: mod.manifest.id };
        }
        continue;
      }

      const actions = rawActions == null ? [] : (Array.isArray(rawActions) ? rawActions : [rawActions]);
      if (byteLength(actions) > mod.manifest.limits.max_output_bytes) {
        state.violations.push({ moduleId: mod.manifest.id, error: `Output exceeded max_output_bytes (${mod.manifest.limits.max_output_bytes})` });
        if (point === 'tool.before_execute') {
          state.toolDecision = { decision: 'deny', reason: `Middleware "${mod.manifest.id}" exceeded max_output_bytes`, by: mod.manifest.id };
        }
        continue;
      }

      for (const action of actions) {
        if (!action || typeof action !== 'object') continue;
        const kind = action.type;
        if (!ACTION_SET.has(kind)) {
          state.violations.push({ moduleId: mod.manifest.id, error: `Unknown middleware action "${kind}"` });
          continue;
        }
        if (kind !== 'Continue' && !mod.allowSet.has(kind)) {
          state.violations.push({ moduleId: mod.manifest.id, error: `Action "${kind}" is not in middleware_actions allowlist` });
          if (point === 'tool.before_execute') {
            state.toolDecision = { decision: 'deny', reason: `Middleware "${mod.manifest.id}" attempted unauthorized action "${kind}"`, by: mod.manifest.id };
          }
          continue;
        }

        switch (kind) {
          case 'Continue':
            break;
          case 'ToolDecision': {
            const dec = ['allow', 'ask', 'deny'].includes(action.decision) ? action.decision : 'deny';
            const prevRank = state.toolDecision ? DECISION_RANK[state.toolDecision.decision] : -1;
            if (DECISION_RANK[dec] >= prevRank) {
              state.toolDecision = { decision: dec, reason: String(action.reason || ''), by: mod.manifest.id };
            }
            break;
          }
          case 'ToolInputRewrite':
            if (action.args && typeof action.args === 'object') state.args = { ...action.args };
            break;
          case 'ToolResultRewrite':
            if (typeof action.result === 'string') state.result = action.result;
            break;
          case 'ToolMediaRedact':
            if (typeof state.result === 'string') {
              const replacement = typeof action.replacement === 'string' ? action.replacement : '[media redacted]';
              state.result = state.result.replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, replacement);
            }
            break;
          case 'ToolShortCircuit':
            state.shortCircuit = { output: String(action.output ?? ''), by: mod.manifest.id };
            break;
          case 'ModelSystemAppend':
            if (typeof action.text === 'string' && action.text) state.systemAppends.push(action.text);
            break;
          case 'ModelMessageAppend':
            if (action.message && typeof action.message === 'object') state.messageAppends.push(action.message);
            break;
          case 'ModelTemperatureSet':
            if (Number.isFinite(Number(action.temperature))) state.temperature = Number(action.temperature);
            break;
          case 'ModelMaxTokensSet':
            if (Number.isFinite(Number(action.maxTokens)) && Number(action.maxTokens) > 0) state.maxTokens = Number(action.maxTokens);
            break;
          case 'TurnAbort':
            state.aborted = true;
            state.abortReason = String(action.reason || `Aborted by ${mod.manifest.id}`);
            break;
          case 'TurnMetadataSet':
            if (typeof action.key === 'string' && action.key) state.metadata[action.key] = action.value;
            break;
          case 'EmitNotice':
            state.notices.push({ moduleId: mod.manifest.id, level: action.level || 'info', text: String(action.text || '') });
            break;
          case 'AuditRecord':
            state.audits.push({ moduleId: mod.manifest.id, event: String(action.event || ''), data: action.data ?? null });
            break;
        }
      }
    }
    return state;
  }

  return Object.freeze({
    modules: Object.freeze(registered.map((r) => r.manifest)),
    run,
  });
}

/** Built-in adapter: wrap action-gate.mjs as a declarative middleware module. */
export function actionGateMiddleware(opts = {}) {
  return {
    manifest: {
      id: 'builtin.action-gate',
      points: ['tool.before_execute'],
      permissions: { middleware_actions: ['ToolDecision', 'AuditRecord'] },
    },
    handle(_point, ctx) {
      const verdict = gateAction(ctx.toolName, ctx.args, ctx.messages || [], opts);
      if (verdict.outcome === 'deny') {
        return [
          { type: 'ToolDecision', decision: 'deny', reason: verdict.rationale || 'Denied by action gate' },
          { type: 'AuditRecord', event: 'action_gate.deny', data: { id: verdict.id, risk: verdict.risk } },
        ];
      }
      return { type: 'Continue' };
    },
  };
}

/** Built-in adapter: wrap hard-policy.mjs as a declarative middleware module. */
export function hardPolicyMiddleware(hardPolicy) {
  return {
    manifest: {
      id: 'builtin.hard-policy',
      points: ['tool.before_execute'],
      permissions: { middleware_actions: ['ToolDecision', 'AuditRecord'] },
    },
    handle(_point, ctx) {
      const res = evaluateHardPolicy(hardPolicy, {
        tool: ctx.toolName,
        args: ctx.args,
        provider: ctx.provider,
        mcpServer: ctx.mcpServer,
        host: ctx.host,
      });
      if (!res.allowed) {
        return [
          { type: 'ToolDecision', decision: 'deny', reason: res.reason },
          { type: 'AuditRecord', event: 'hard_policy.deny', data: { domain: res.domain, violated: res.violated } },
        ];
      }
      return { type: 'Continue' };
    },
  };
}
