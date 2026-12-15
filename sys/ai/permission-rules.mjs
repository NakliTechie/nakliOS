// AC-7c — permission rules in the shape people already know, plus the modes.
//
// The action gate (action-gate.mjs) decides risk from what an action DOES. That is the right
// backstop, but it is not something an owner can steer: you cannot write down "npm test is always
// fine here" or "never touch the deploy script". So, alongside the gate:
// Tool(specifier) rules in allow/deny/ask lists, plus a permission MODE.
//
// Execution and permission inspection use one quote-aware AST. Every branch,
// substitution, function body and executable wrapper contributes its commands.
// Dynamic executable positions remain uninspectable and fail closed.
//
// PRECEDENCE: deny beats ask beats allow. A deny rule is absolute; it is the
// one thing that survives bypass mode, because writing "never do this" and having a mode ignore it
// would make deny rules worthless.

import { inspectShell, describeInvocation, commandMatches } from '../rig/cli/language-inspect.mjs';
import { evaluateHardPolicy } from './hard-policy.mjs';

const SHELL_CONTEXT = Symbol('trusted shell permission context');
export function withShellContext(args, context) { return { ...args, [SHELL_CONTEXT]: context }; }
export const inspectShellArguments = (args) => inspectShell(args?.command, args?.[SHELL_CONTEXT]);
const inspected = inspectShellArguments;

export const MODES = Object.freeze(['default', 'acceptEdits', 'bypass']);

export const MODE_LABEL = Object.freeze({
  default: 'Ask about risky actions',
  acceptEdits: 'Auto-accept file edits, ask about the rest',
  bypass: 'Bypass — never ask (dangerous)',
});

const EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'edit_lines']);
const SHELL_TOOLS = new Set(['shell', 'bash', 'sh']);

/** "Bash(git push:*)" -> { tool:'bash', spec:'git push', prefix:true }. null if unparseable. */
export function parseRule(str) {
  const m = /^\s*([A-Za-z_][\w-]*)\s*(?:\(([\s\S]*)\))?\s*$/.exec(String(str || ''));
  if (!m) return null;
  const tool = m[1].toLowerCase();
  let spec = m[2] == null ? null : String(m[2]).trim();
  let prefix = false;
  if (spec !== null && spec.endsWith(':*')) { prefix = true; spec = spec.slice(0, -2).trim(); }
  else if (spec === '*') { spec = ''; prefix = true; }
  return { tool, spec, prefix, source: String(str) };
}

/** Canonical executable segments; null means inspection cannot prove the invoked verbs. */
export function segments(command) { return inspectShell(command)?.map(describeInvocation) ?? null; }

// A path spec is a glob: * within a segment, ** across segments.
function globToRe(glob) {
  const esc = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc.replace(/\*\*/g, ' ').replace(/\*/g, '[^/]*').replace(/ /g, '.*') + '$');
}

/**
 * Does this rule cover this call?
 *   'all'  — every segment matches (enough to ALLOW)
 *   'some' — at least one segment matches (enough to DENY)
 *   'none'
 * The all/some split is the load-bearing part: Bash(ls:*) must not allow `ls && rm -rf /`, while
 * Bash(rm:*) in a deny list must still catch the rm hiding at the end of it.
 */
export function ruleCovers(rule, toolName, args = {}, { possible = false, analysis } = {}) {
  if (!rule) return 'none';
  const name = String(toolName || '').toLowerCase();
  const isShell = SHELL_TOOLS.has(name);
  const ruleIsShell = rule.tool === 'bash' || rule.tool === 'shell' || rule.tool === 'sh';
  if (isShell && ruleIsShell) {
    const segs = analysis === undefined ? inspected(args) : analysis;
    if (segs === null || !segs.length) return 'none';   // cannot reason => cannot match => falls to ask
    const hits = segs.filter((c) => commandMatches(rule, c, possible)).length;
    return hits === segs.length ? 'all' : (hits > 0 ? 'some' : 'none');
  }
  if (isShell !== ruleIsShell) return 'none';
  if (rule.tool !== name) return 'none';
  if (rule.spec === null || rule.spec === '') return 'all';
  const path = (args && (args.path || args.file || args.url)) || '';
  return globToRe(rule.spec).test(String(path)) ? 'all' : 'none';
}

/**
 * H1 (iii #41, 2026-09-24): a rule that does not parse was dropped in silence, so a typo in a DENY
 * rule (`shell(rm:*` — no closing paren; `shell rm` — a space) matched nothing, and bypass turned
 * that `unmatched` into allow. An unreadable rule is a configuration error the owner is shown, and
 * it fails CLOSED: an unreadable deny refuses its tool (every tool, when no tool name can be read
 * off it), an unreadable ask asks for its tool, an unreadable allow allows nothing.
 * Returns [{ list, source, tool }] — tool is the leading name when one can be read, else null.
 */
export function invalidRules(cfg) {
  const out = [];
  for (const list of ['deny', 'ask', 'allow']) {
    for (const r of (cfg && Array.isArray(cfg[list]) ? cfg[list] : [])) {
      if (parseRule(r)) continue;
      const m = /^\s*([A-Za-z_][\w-]*)/.exec(String(r ?? ''));
      out.push({ list, source: String(r ?? ''), tool: m ? m[1].toLowerCase() : null });
    }
  }
  return out;
}

// Does an unreadable rule's leading tool name reach this call? null reaches everything.
function invalidReaches(bad, toolName) {
  if (bad.tool === null) return true;
  const name = String(toolName || '').toLowerCase();
  if (SHELL_TOOLS.has(name) && SHELL_TOOLS.has(bad.tool)) return true;
  return bad.tool === name;
}

/**
 * The owner's rules, applied. decision is 'allow' | 'deny' | 'ask' | 'unmatched'.
 * `unmatched` means the rules say nothing and the caller falls through to the action gate — these
 * rules are an override layer, not a replacement for it.
 */
export function decideByRules(cfg, toolName, args) {
  // This object's key order is decorative — precedence is the ORDER OF THE LOOPS below, and
  // reordering these keys provably changes nothing (a mutation doing so is inert). Said out loud
  // because "the object is in precedence order" is exactly the kind of thing a reader assumes.
  const lists = { deny: [], ask: [], allow: [] };
  for (const k of Object.keys(lists)) {
    for (const r of (cfg && Array.isArray(cfg[k]) ? cfg[k] : [])) {
      const p = parseRule(r); if (p) lists[k].push(p);
    }
  }
  const bad = invalidRules(cfg);
  // Malformed deny rules retain precedence even when wrapper segmentation
  // would otherwise fall back to an applicable ask rule.
  for (const b of bad) {
    if (b.list === 'deny' && invalidReaches(b, toolName)) {
      return { decision: 'deny', rule: b.source, invalid: true,
        why: 'your deny rule "' + b.source + '" cannot be read, so ' + (b.tool ? 'every ' + b.tool + ' call' : 'every call') + ' is refused until you fix it (⋯ → Policy)' };
    }
  }
  // A shell line that cannot be split into the commands it runs cannot be CHECKED against a shell deny
  // or ask rule — and 'unmatched' used to let bypass allow it (\`rm -rf \${DIR}\`, a heredoc before SH3).
  // Fail closed: any shell deny rule refuses it; otherwise it asks even without configured rules.
  const isShellCall = SHELL_TOOLS.has(String(toolName || '').toLowerCase());
  const analysis = isShellCall ? inspected(args) : undefined;
  if (isShellCall && analysis === null) {
    const shellRule = (k) => lists[k].find((r) => r.tool === 'bash' || r.tool === 'shell' || r.tool === 'sh');
    const d = shellRule('deny'); if (d) return { decision: 'deny', uninspectable: true, rule: d.source, why: 'this command line cannot be split into the commands it runs, so your deny rule (' + d.source + ') cannot be checked — refused' };
    const a = shellRule('ask'); if (a) return { decision: 'ask', uninspectable: true, rule: a.source, why: 'this command line cannot be split into the commands it runs, so your ask rule (' + a.source + ') asks' };
    return { decision: 'ask', uninspectable: true, rule: null,
      why: 'the executable command cannot be determined before expansion, so this invocation needs approval' };
  }
  // Deny first, and 'some' is enough: one refused command in a chain refuses the chain.
  for (const r of lists.deny) {
    const c = ruleCovers(r, toolName, args, { possible: true, analysis });
    if (c === 'all' || c === 'some') return { decision: 'deny', rule: r.source, why: 'a deny rule matches (' + r.source + ')' };
  }
  for (const r of lists.ask) {
    const c = ruleCovers(r, toolName, args, { possible: true, analysis });
    if (c === 'all' || c === 'some') return { decision: 'ask', rule: r.source, why: 'an ask rule matches (' + r.source + ')' };
  }
  for (const b of bad) {
    if (b.list === 'ask' && invalidReaches(b, toolName)) {
      return { decision: 'ask', rule: b.source, invalid: true, why: 'your ask rule "' + b.source + '" cannot be read, so this asks' };
    }
  }
  // Different allow rules may cover different commands, but none may be omitted.
  if (isShellCall && analysis?.length) {
    const applicable = lists.allow.filter((rule) => SHELL_TOOLS.has(rule.tool));
    if (analysis.every((argv) => applicable.some((rule) => commandMatches(rule, argv)))) {
      return { decision: 'allow', rule: applicable.map((rule) => rule.source).join(', '), why: 'allow rules cover every executable command' };
    }
  } else if (!isShellCall) for (const r of lists.allow) {
    if (ruleCovers(r, toolName, args) === 'all') return { decision: 'allow', rule: r.source, why: 'an allow rule matches (' + r.source + ')' };
  }
  return { decision: 'unmatched', rule: null, why: '' };
}

/**
 * The mode's say, applied AFTER the rules.
 *
 * `bypass` is the escape hatch: no prompts, for when you are watching and want to get on with it.
 * It does NOT override a deny rule — that is handled before this is called — and it does not
 * override the action gate's `critical` tier, the handful of things that cannot be undone.
 * Everything else it waves through.
 */
export function applyMode(mode, toolName, args, { gateVerdict = null, hardPolicy = null, provider = null, mcpServer = null, host = null } = {}) {
  if (hardPolicy) {
    const hp = evaluateHardPolicy(hardPolicy, { tool: toolName, args, provider, mcpServer, host });
    if (!hp.allowed) {
      return { decision: 'deny', hardPolicy: true, domain: hp.domain, why: hp.reason };
    }
  }
  const m = MODES.includes(mode) ? mode : 'default';
  if (m === 'bypass') {
    if (gateVerdict && gateVerdict.outcome === 'deny' && gateVerdict.liftable === false) {
      return { decision: 'deny', why: 'bypass does not cover this: ' + (gateVerdict.why || 'it cannot be undone') };
    }
    return { decision: 'allow', why: 'bypass mode' };
  }
  if (m === 'acceptEdits' && EDIT_TOOLS.has(String(toolName || '').toLowerCase())) {
    return { decision: 'allow', why: 'edits are auto-accepted in this mode' };
  }
  return { decision: 'unmatched', why: '' };
}

/** Is this a mode a person must be told they are in? */
export function modeIsLoud(mode) { return mode === 'bypass'; }
