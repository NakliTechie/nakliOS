// compaction — keeping a long agent transcript under a token budget without
// losing the recent working context (pi's algorithm + omp's `shake`).
//
// Two moves, cheapest first:
//   1. shake (LLM-free): swap the bodies of OLD, bulky tool results for a
//      reference. Costs nothing but a Map insert — in a browser, where an extra
//      model call is expensive, this is the first line of defence. What the ref
//      TELLS the model depends on `retrievable`: with a run record behind it, the
//      exact `history` calls plus a verbatim phrase to search by; without one, that
//      the content is gone. It never names a retrieval the caller cannot serve.
//   2. summarize (LLM, optional): only if shaking did not get under budget, fold
//      the older region into one summary system message via an injected async
//      summarize(olderMessages) -> string. No summarizer wired ⇒ the older region
//      is dropped (with a marker) rather than blocking.
//
// Hard rules (omp): never cut inside a turn — the kept region always begins at a
// user/assistant boundary, so an assistant tool-call turn is never separated from
// its tool results. Leading system messages are always preserved.
//
// Pure and headless: the token estimator is injected (defaults to the loop's
// ~4-chars/token proxy), so this is fully unit-testable with a scripted estimator.

import { listingShape } from './tool-result-kind.mjs';
import { estimateTokens } from './agent-loop.mjs';

// How many leading messages are the pinned system preamble (never compacted).
// A summarizing compaction leaves ONE user turn starting with this head, where the older region was:
// a loop-authored [coordination] note, not the owner speaking. It is a user turn, not a system
// message, because the request must still open with a user turn (Anthropic requires it) and the run
// record rebuilds user turns but drops system messages. A later compaction finds it at the start of
// the older region and folds it into the next summary, so summaries never stack.
export const SUMMARY_HEAD = '[coordination] Earlier context (compacted):';

// True for owner-authored user turns; false for loop-authored [coordination] notes
// (including previous compaction summaries, working-context blocks, and nudges).
export function isOwnerUserMessage(m) {
  if (m?.role !== 'user') return false;
  if (typeof m.content === 'string' && m.content.startsWith('[coordination]')) return false;
  return true;
}

function systemPrefixLen(messages) {
  let n = 0;
  while (n < messages.length && messages[n]?.role === 'system') n++;
  return n;
}

// The cut index: walk back from the end accumulating tokens until we have kept
// ~keepRecentTokens, then snap earlier to a turn boundary (a user/assistant
// message, never a tool result) so no turn is split. Never crosses into the
// system prefix.
function findCut(messages, keepRecentTokens, estimate, sysEnd) {
  let acc = 0;
  let cut = messages.length;
  for (let i = messages.length - 1; i >= sysEnd; i--) {
    const t = estimate([messages[i]]);
    // Don't pull a message into the recent window if it would blow the budget —
    // a single huge old tool result belongs in the older (shakeable) region, not
    // protected as "recent". The acc>0 guard keeps the kept window non-empty.
    if (acc > 0 && acc + t > keepRecentTokens) break;
    acc += t;
    cut = i;
  }
  // Snap to a boundary: kept must start at a user/assistant message, not a tool
  // result (which would orphan it from its assistant tool-call turn).
  while (cut > sysEnd && messages[cut]?.role === 'tool') cut--;
  return cut;
}

// A body the RECORD will not store verbatim. `eventText` in sys/history/run-record.mjs clips a
// data: URI or a long unbroken base64-ish run to a "[N bytes binary/base64 …]" placeholder — so
// a search for any slice of one returns zero hits, and a ref promising that search would be the
// very defect this module exists to remove. These two patterns MIRROR that module; the test
// `an elided body the record would clip promises nothing` pins them together, so a change there
// that is not made here fails the gate rather than silently re-opening the hole.
const RECORD_CLIPS_DATA_URI = /^data:[^;,]*;base64,/;
const RECORD_CLIPS_BLOB = /^[A-Za-z0-9+/]{2000,}={0,2}$/;
function recordWouldClip(content) {
  const t = String(content).trim();
  return RECORD_CLIPS_DATA_URI.test(t) || RECORD_CLIPS_BLOB.test(t);
}

// A search handle for an elided body: a contiguous, verbatim slice of the content that a
// `history` search can actually match. Substring-only transforms (picking a line, trimming,
// slicing) — anything else would produce a query that does not occur in the record.
// Returns '' when nothing usable is there, which is how the caller knows not to promise a
// retrieval.
function searchHandle(content, max = 48) {
  if (recordWouldClip(content)) return '';   // the record keeps a placeholder, not this text
  const head = content.slice(0, 400);
  let best = '';
  for (const line of head.split('\n')) {
    const t = line.trim();
    if (t.length > best.length) best = t;
  }
  best = best.slice(0, max).trim();
  return best.length >= 8 ? best : '';
}

// LLM-free reduction: replace the bodies of bulky tool results in `region` with a reference
// the model can act on. Returns { messages, artifacts, saved } where artifacts maps ref id ->
// original content. `protect` keeps the newest N tokens of the region untouched.
//
// `retrievable` is the whole honesty question. The ref text used to say "read it with the read
// tool" against an `artifact://` id — but `read` reads workspace files, cannot resolve that id,
// and no caller keeps the artifacts map, so the content was simply gone and the model was
// instructed to perform an impossible retrieval (forward-pass R1a). Pointing at the `history`
// tool instead is only true when the caller is writing a run record AND the model is given
// something to search FOR: the body it would query by is the very thing that was elided.
// So the ref carries a verbatim handle, and a caller that keeps no record gets the plain
// statement that the content is gone.
// CRIB-A A3 (osaurus B6, 2026-09-13): a LISTING is the commonest bulky tool result — `ls -l` (one
// `d name` / `- name` per line) or a `find` (one path per line). When it ages into the shakeable
// region it collapses to its COUNT, not to a generic "chars elided": the model keeps the one fact
// a stale listing still carries (how many entries there were) and re-lists if it needs the names.
// Only a `shell` result can be one: a `read` of a bulleted note, a requirements file or an env
// dump has the same shape, and eliding it to "N entries" would lose what the model read it for
// (the checker's probe, 2026-09-13). A path listing needs a `/` on every line for the same reason.
// B6 (2026-09-17): the listing reading lives with the other text classifiers (tool-result-kind.mjs);
// compaction keeps the count.
export function listingEntries(text, opts = {}) {
  const s = listingShape(text, opts);
  return s ? s.entries : null;
}
export { listingShape };

// The provider and the persisted transcript may strip private message fields.
// Recognise our own references from their public content so a later shake does
// not replace a history handle with a reference to that reference.
function alreadyElided(content) {
  if (typeof content !== 'string' || content.length > 600 || !content.endsWith(']')) return false;
  if (!/^\[(?:tool output elided — \d+ chars|listing elided — \d+ entries)(?: from `[^`\n]+`)?\./.test(content)) return false;
  return content.includes(' The full result is in this task\'s run history:') ||
    content.includes(' This content is GONE:') ||
    content.includes(' Re-run the listing if you need the names; do not guess them.');
}

export function shake(region, { estimate = estimateTokens, minChars = 200, artifactPrefix = 'artifact://tool-', retrievable = false } = {}) {
  const artifacts = new Map();
  let saved = 0;
  let counter = 0;
  // tool_call_id -> the tool's name, so the ref can say WHICH tool produced the body.
  const names = new Map();
  for (const m of region) {
    if (!Array.isArray(m?.tool_calls)) continue;
    for (const c of m.tool_calls) if (c?.id) names.set(c.id, c.function?.name || '');
  }
  const out = region.map((m) => {
    if (m?.role === 'tool' && typeof m.content === 'string' && m.content.length >= minChars && !alreadyElided(m.content)) {
      const id = `${artifactPrefix}${++counter}`;
      artifacts.set(id, m.content);
      saved += estimate([m]);
      const name = m.name || names.get(m.tool_call_id) || '';
      const from = name ? ` from \`${name}\`` : '';
      const handle = retrievable ? searchHandle(m.content) : '';
      const entries = listingEntries(m.content, { tool: name });
      const ref = entries !== null
        // a listing: the count survives; the names are one `ls`/`find` away — or one history search
        ? `[listing elided — ${entries} entries${from}. Re-run the listing if you need the names; do not guess them.${handle ? ` The full listing is in this task's run history: history {"op":"search","query":${JSON.stringify(handle)}}.` : ''}]`
        : handle
        // The record keeps every tool result and `history` searches it, so name the exact two
        // calls and hand over a phrase that occurs in the stored text. The last clause is not a
        // hedge: the carry happens before the record is written, so a failed save is a real
        // outcome the model must be able to recognise rather than retry forever.
        ? `[tool output elided — ${m.content.length} chars${from}. The full result is in this task's run history: `
          + `history {"op":"search","query":${JSON.stringify(handle)}} then history {"op":"read","id":"<the hit's id>"}. `
          + `If that search returns no hits, the record was not saved and this content is gone.]`
        // Nothing retains it. Say so, and say what to do instead — an agent told only that
        // output is "elided" will burn turns hunting for it.
        : `[tool output elided — ${m.content.length} chars${from}. This content is GONE: it was not preserved anywhere you can read. `
          + `Do not try to retrieve it. Work from what remains, or make the tool call again if you need the output.]`;
      saved -= estimate([{ role: 'tool', content: ref }]);
      return { ...m, content: ref, _artifact: id };
    }
    return m;
  });
  return { messages: out, artifacts, saved };
}

// C2 (iii #25, 2026-09-24): small tool results are immortal under `shake` — each is below minChars,
// so a long run's hundreds of `exit 0`s, short cats and one-line greps ride to the end (the iii gist's
// 63k–76k-token floor). When their AGGREGATE in the older region crosses `aggregateTokens`, each is cut
// to its first `keepChars` characters and a note of its size. This runs after the bulky shake and
// before the drop/summarize — so it can spare the whole older region from being dropped. Results
// already elided by `shake` are left as they are.
const SMALL_CUT = /… \[old result cut — \d+ chars\]$/;
export function shakeSmall(region, { estimate = estimateTokens, minChars = 200, keepChars = 60, aggregateTokens = 2000 } = {}) {
  // a result this pass already cut is recognised by its marker — no private field rides to the provider
  const small = region.filter((m) => m?.role === 'tool' && typeof m.content === 'string' && m.content.length < minChars && m.content.length > keepChars + 20 && !m._artifact && !alreadyElided(m.content) && !SMALL_CUT.test(m.content));
  const cost = small.reduce((n, m) => n + estimate([m]), 0);
  if (cost < aggregateTokens) return { messages: region, saved: 0, collapsed: 0 };
  let saved = 0, collapsed = 0;
  const out = region.map((m) => {
    if (!small.includes(m)) return m;
    const next = { ...m, content: `${m.content.slice(0, keepChars)}… [old result cut — ${m.content.length} chars]` };
    saved += estimate([m]) - estimate([next]); collapsed++;
    return next;
  });
  return { messages: out, saved, collapsed };
}

// The top-level pass. Returns:
//   { messages, compacted, method, artifacts, droppedTokens }
// method ∈ 'none' | 'shake' | 'summarize' | 'drop'.
export async function compactConversation(messages, {
  threshold = 20_000,        // stay at/under this many estimated tokens
  keepRecentTokens = 8_000,  // protect at least this much recent context
  estimate = estimateTokens,
  summarize = null,          // optional async (olderMessages) => string
  shakeMinChars = 200,
  // True only when the caller persists a run record of THIS transcript — that record is what
  // an elided body is recoverable from. Default false: promise nothing by default.
  retrievable = false,
  // Hermes verbatim user-message rule: never summarize or drop owner user turns so early
  // instructions survive compaction byte-for-byte; compact only assistant, tool, and
  // loop-authored [coordination] turns.
  preserveUserMessages = true,
} = {}) {
  const before = estimate(messages);
  if (before <= threshold) return { messages, compacted: false, method: 'none', artifacts: new Map(), droppedTokens: 0 };

  const sysEnd = systemPrefixLen(messages);
  const cut = findCut(messages, keepRecentTokens, estimate, sysEnd);
  const system = messages.slice(0, sysEnd);
  const older = messages.slice(sysEnd, cut);
  const kept = messages.slice(cut);
  if (!older.length) {
    // Everything recent is already within one turn / the budget can't shrink.
    return { messages, compacted: false, method: 'none', artifacts: new Map(), droppedTokens: 0 };
  }

  // 1. shake the older region.
  const shaken = shake(older, { estimate, minChars: shakeMinChars, retrievable });
  let next = [...system, ...shaken.messages, ...kept];
  if (estimate(next) <= threshold) {
    return { messages: next, compacted: true, method: 'shake', artifacts: shaken.artifacts, droppedTokens: shaken.saved };
  }

  // 1b. C2: still over → collapse the old small results once their total is worth it.
  const small = shakeSmall(shaken.messages, { estimate, minChars: shakeMinChars });
  if (small.collapsed) {
    shaken.messages = small.messages; shaken.saved += small.saved;
    next = [...system, ...shaken.messages, ...kept];
    if (estimate(next) <= threshold) {
      return { messages: next, compacted: true, method: 'shake', artifacts: shaken.artifacts, droppedTokens: shaken.saved, smallCollapsed: small.collapsed };
    }
  }

  // 2. still over → summarize (or drop) the older region.
  const preservedUsers = preserveUserMessages ? older.filter(isOwnerUserMessage) : [];
  const compactable = preserveUserMessages ? older.filter((m) => !isOwnerUserMessage(m)) : older;
  const compactableShaken = preserveUserMessages ? shaken.messages.filter((m) => !isOwnerUserMessage(m)) : shaken.messages;
  if (!compactable.length) {
    return {
      messages: next,
      compacted: shaken.saved > 0,
      method: shaken.saved > 0 ? 'shake' : 'none',
      artifacts: shaken.artifacts,
      droppedTokens: shaken.saved,
      preservedUsers: preservedUsers.length,
    };
  }
  const olderTokens = estimate(compactableShaken);
  if (typeof summarize === 'function') {
    let summary;
    try { summary = await summarize(compactable); }
    catch (e) { summary = `[compaction summary unavailable: ${String(e?.message || e)}]`; }
    const summaryMsg = { role: 'user', content: `${SUMMARY_HEAD}\n${summary}` };
    next = [...system, ...preservedUsers, summaryMsg, ...kept];
    return { messages: next, compacted: true, method: 'summarize', artifacts: shaken.artifacts, droppedTokens: olderTokens, preservedUsers: preservedUsers.length };
  }

  const marker = { role: 'system', content: `[${compactable.length} earlier messages (~${olderTokens} tokens) were dropped to stay under the context budget.]` };
  next = [...system, ...preservedUsers, marker, ...kept];
  return { messages: next, compacted: true, method: 'drop', artifacts: shaken.artifacts, droppedTokens: olderTokens, preservedUsers: preservedUsers.length };
}
