// Conformance — transcript compaction (shake + boundary-safe cut + summarize).
//
//   node sys/ai/test/compaction.test.mjs
//
// Pure/headless: a scripted token estimator drives the thresholds, so the cut
// boundaries and the shake/summarize/drop ladder are verified deterministically.

import { shake, compactConversation, listingEntries, listingShape , shakeSmall } from '../compaction.mjs';
import { estimateTokens } from '../agent-loop.mjs';
import { normaliseAgentMessages } from '../agent-protocol.mjs';

let passed = 0;
const failures = [];
async function test(name, fn) { try { await fn(); passed++; } catch (e) { failures.push({ name, message: e.message }); } }
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'ne'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }
function assert(c, m) { if (!c) throw new Error(m || 'assert'); }

const big = (n) => 'x'.repeat(n);

// ── shake: bulky old tool results become artifact refs ──────────────────
await test('shake elides large tool results and preserves them in artifacts', () => {
  const region = [
    { role: 'assistant', content: null, tool_calls: [{ function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 't1', content: big(4000) },
    { role: 'tool', tool_call_id: 't2', content: 'short' },
  ];
  const r = shake(region, { minChars: 200 });
  assert(/elided/.test(r.messages[1].content), 'big tool result elided');
  eq(r.messages[2].content, 'short', 'short tool result untouched');
  eq(r.artifacts.size, 1, 'one artifact captured');
  assert(r.artifacts.get(r.messages[1]._artifact).length === 4000, 'full content recoverable');
  assert(r.saved > 0, 'reported a token saving');
});

await test('repeated shake keeps the original size and history handle after private fields are stripped', () => {
  const body = 'original output search handle for a failed command\n' + 'a useful result line\n'.repeat(400);
  const region = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'again', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'again', content: body },
  ];
  const first = shake(region, { minChars: 100, retrievable: true });
  const reference = first.messages[1].content;
  assert(reference.length <= 600, 'a generated reference fits the recogniser size bound');
  assert(reference.includes(`${body.length} chars`), 'first reference keeps the original byte-scale size');
  assert(reference.includes('history {"op":"search"'), 'first reference contains a history search');
  const persisted = JSON.parse(JSON.stringify(normaliseAgentMessages(first.messages)));
  const second = shake(persisted, { minChars: 100, retrievable: true });
  eq(second.messages[1].content, reference, 'second shake does not create a reference to a reference');
  eq(second.artifacts.size, 0, 'an old reference is not retained as a new artifact');
  const small = shakeSmall(persisted, { minChars: 1000, aggregateTokens: 1 });
  eq(small.messages[1].content, reference, 'aggregate small-result compaction also leaves the reference intact');
  const stillPrivate = [{ role: 'tool', content: 'unusual body ' + 'z'.repeat(130), _artifact: 'already-registered' }];
  eq(shakeSmall(stillPrivate, { aggregateTokens: 1 }).collapsed, 0,
    'the existing private artifact guard still protects non-reference content');
  const echoed = [{ role: 'tool', content: reference.slice(0, -1) + 'x'.repeat(800) + ']' }];
  assert(shake(echoed, { minChars: 100 }).artifacts.size === 1,
    'a long tool output that resembles a reference remains eligible for compaction');
  const gone = shake(region, { minChars: 100, retrievable: false }).messages;
  eq(shake(normaliseAgentMessages(gone), { minChars: 100 }).messages[1].content, gone[1].content,
    'a non-retrievable reference does not become a false history promise');
  const listing = [region[0], { role: 'tool', tool_call_id: 'again', content: Array.from({ length: 80 }, (_, i) => `src/file-${i}.mjs`).join('\n') }];
  const firstListing = shake(listing, { minChars: 100, retrievable: true }).messages;
  eq(shake(normaliseAgentMessages(firstListing), { minChars: 100, retrievable: true }).messages[1].content,
    firstListing[1].content, 'a listing keeps its original count and history handle');
});

await test('a second conversation compaction preserves an earlier reference and compacts a new result', async () => {
  const call = (id, body) => [
    { role: 'assistant', content: null, tool_calls: [{ id, function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: body },
  ];
  const first = await compactConversation([
    { role: 'system', content: 'system' }, { role: 'user', content: 'first' },
    ...call('old', 'FIRST ORIGINAL HANDLE\n' + big(10_000)),
    { role: 'user', content: 'recent' }, { role: 'assistant', content: 'done' },
  ], { threshold: 1000, keepRecentTokens: 100, retrievable: true });
  eq(first.method, 'shake');
  const originalRef = first.messages.find((m) => m.tool_call_id === 'old').content;
  const persisted = JSON.parse(JSON.stringify(normaliseAgentMessages(first.messages)));
  const second = await compactConversation([
    ...persisted, { role: 'user', content: 'second' }, ...call('new', 'SECOND ORIGINAL HANDLE\n' + big(10_000)),
    { role: 'user', content: 'now review' },
  ], { threshold: 1300, keepRecentTokens: 100, retrievable: true });
  eq(second.method, 'shake');
  eq(second.messages.find((m) => m.tool_call_id === 'old').content, originalRef);
  assert(/SECOND ORIGINAL HANDLE|history \{"op":"search"/.test(second.messages.find((m) => m.tool_call_id === 'new').content));
  assert(second.messages.some((m) => m.content === 'now review'), 'recent turn remains');
});

// ── compaction is a no-op under budget ──────────────────────────────────
await test('compactConversation leaves an under-budget transcript untouched', async () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ];
  const r = await compactConversation(msgs, { threshold: 10_000 });
  eq(r.compacted, false, 'not compacted');
  eq(r.method, 'none', 'method none');
  eq(r.messages, msgs, 'same array returned');
});

// ── shake path gets it back under budget ────────────────────────────────
await test('compaction shakes bulky old tool output to get under budget', async () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'do a big search' },
    { role: 'assistant', content: null, tool_calls: [{ function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 't1', content: big(60_000) }, // ~15k tokens, old + bulky
    { role: 'user', content: 'now do a small thing' },
    { role: 'assistant', content: 'ok done' },
  ];
  const r = await compactConversation(msgs, { threshold: 5_000, keepRecentTokens: 500 });
  eq(r.compacted, true, 'compacted');
  eq(r.method, 'shake', 'via shake (no LLM)');
  assert(estimateTokens(r.messages) <= 5_000, 'now under budget');
  // The recent turn survives verbatim.
  assert(r.messages.some((m) => m.content === 'now do a small thing'), 'recent user turn kept');
  assert(r.messages[0].role === 'system' && r.messages[0].content === 'sys', 'system preamble kept');
});

// ── never split a turn: kept region starts at a boundary, not a tool msg ─
await test('the kept region never begins with an orphaned tool result', async () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old' },
    { role: 'assistant', content: null, tool_calls: [{ function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a', content: big(30_000) },
    { role: 'assistant', content: null, tool_calls: [{ function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'b', content: big(30_000) },
    { role: 'assistant', content: 'final' },
  ];
  const r = await compactConversation(msgs, { threshold: 4_000, keepRecentTokens: 200 });
  // Find the first non-system message in the output; it must be user/assistant.
  const firstNonSys = r.messages.find((m) => m.role !== 'system');
  assert(firstNonSys.role === 'user' || firstNonSys.role === 'assistant', `boundary respected, got ${firstNonSys.role}`);
});

// ── summarize path when shake is not enough ─────────────────────────────
await test('compaction summarizes when shaking cannot get under budget', async () => {
  // Bulk lives in ASSISTANT/USER text (shake only elides tool results), so shake
  // alone can't help — the summarizer must run.
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: big(40_000) },
    { role: 'assistant', content: big(40_000) },
    { role: 'user', content: 'recent' },
    { role: 'assistant', content: 'ok' },
  ];
  let summarizedInput = null;
  const r = await compactConversation(msgs, {
    threshold: 5_000,
    keepRecentTokens: 200,
    summarize: async (older) => { summarizedInput = older; return 'the user asked for two big things'; },
  });
  eq(r.compacted, true, 'compacted');
  eq(r.method, 'summarize', 'used the summarizer');
  assert(summarizedInput && summarizedInput.length >= 1, 'older region handed to the summarizer');
  assert(r.messages.some((m) => /two big things/.test(m.content || '')), 'summary injected');
  assert(r.messages.some((m) => m.content === 'recent'), 'recent turn kept');
});

// ── drop path when no summarizer is wired ───────────────────────────────
await test('compaction drops the older region (with a marker) when no summarizer is wired', async () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: big(40_000) },
    { role: 'assistant', content: big(40_000) },
    { role: 'user', content: 'recent' },
    { role: 'assistant', content: 'ok' },
  ];
  const r = await compactConversation(msgs, { threshold: 5_000, keepRecentTokens: 200 });
  eq(r.method, 'drop', 'dropped');
  assert(r.messages.some((m) => /were dropped/.test(m.content || '')), 'a drop marker was left');
  assert(r.droppedTokens > 0, 'reported dropped tokens');
});

await test('R1a: with no record behind it, the elision says the content is GONE', () => {
  // It used to say "read it with the read tool" against an `artifact://` id — `read` reads
  // workspace files, cannot resolve that id, and no caller keeps the artifacts map. Default is
  // now the honest statement, not a softer impossible pointer.
  const region = [{ role: 'tool', content: 'x'.repeat(4000) }];
  const r = shake(region);
  const ref = r.messages[0].content;
  assert(!/read tool/.test(ref), `must not point at a tool that cannot resolve it: ${ref}`);
  assert(!/artifact:\/\//.test(ref), 'no unresolvable id is shown to the model');
  assert(!/history/.test(ref), 'no record is being kept, so history must not be promised either');
  assert(/GONE/.test(ref), `it states plainly that the content is gone: ${ref}`);
  assert(r.artifacts.size === 1, 'the map is still returned for a caller that wants to resolve ids');
});

await test('retrievable: the ref names the tool, the exact calls, and a query that is a real substring', () => {
  const body = ['npm test -- grant.spec.js', '17 passing', '1 failing: scope leak on revoke'].join('\n') + '\n' + 'x'.repeat(4000);
  const region = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: body },
  ];
  const ref = shake(region, { retrievable: true }).messages[1].content;
  assert(/history/.test(ref), `names the tool that can retrieve it: ${ref}`);
  assert(/"op":"search"/.test(ref) && /"op":"read"/.test(ref), `names both ops: ${ref}`);
  assert(/`shell`/.test(ref), `names the tool that produced the body: ${ref}`);
  assert(!/artifact:\/\//.test(ref), 'still no unresolvable id');
  // The load-bearing property: the query is text that OCCURS in the stored result. A handle the
  // model cannot match would be the same defect wearing a different tool name.
  const q = JSON.parse(ref.match(/"query":("(?:[^"\\]|\\.)*")/)[1]);
  assert(q.length >= 8, `handle is substantial: ${JSON.stringify(q)}`);
  assert(body.includes(q), `the handed query is a verbatim substring of the elided body: ${JSON.stringify(q)}`);
});

await test('retrievable: a body with no usable handle falls back to the GONE wording', () => {
  // Nothing to search by ⇒ nothing to promise, even with a record behind it.
  const r = shake([{ role: 'tool', content: 'ab\n'.repeat(1000) }], { retrievable: true });
  assert(/GONE/.test(r.messages[0].content), `no handle ⇒ no promise: ${r.messages[0].content}`);
});

await test('compactConversation threads retrievable through to the shaken refs', async () => {
  const msgs = () => ([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'do a big search' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'grant scope check failed\n' + big(60_000) },
    { role: 'user', content: 'now do a small thing' },
    { role: 'assistant', content: 'ok done' },
  ]);
  const off = await compactConversation(msgs(), { threshold: 5_000, keepRecentTokens: 500 });
  assert(off.messages.some((m) => /GONE/.test(m.content || '')), 'default promises nothing');
  const on = await compactConversation(msgs(), { threshold: 5_000, keepRecentTokens: 500, retrievable: true });
  assert(on.messages.some((m) => /"op":"search"/.test(m.content || '')), 'retrievable reaches the ref text');
});

// ── end to end: the query the ref hands the model actually retrieves the body ──
await test('the ref\'s query retrieves the full body from a real run record', async () => {
  const { createRunRecorder, searchRecords, readEvent, loadRecord } = await import('../../history/run-record.mjs');
  const body = 'grant scope check failed on revoke\n' + 'y'.repeat(6000);

  // A real record of the run whose transcript is about to be compacted.
  const rec = createRunRecorder({ app: 'anvil', principal: 'anvil:test' });
  await rec.start({ messages: [{ role: 'user', content: 'run the gate' }] });
  rec.onEvent({ type: 'tool-call', id: 'c1', name: 'shell', args: { command: 'npm test' }, step: 1 });
  rec.onEvent({ type: 'tool-result', id: 'c1', name: 'shell', result: body, step: 1 });
  await rec.settled();
  const entries = [{ runId: 'run-1', taskId: 't1', record: loadRecord(rec.export()) }];

  // Now compact that same transcript, with the record behind it.
  const r = shake([
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: body },
  ], { retrievable: true });
  const ref = r.messages[1].content;

  // Follow the ref exactly as the model would: search by the handed query, then read the hit.
  const query = JSON.parse(ref.match(/"query":("(?:[^"\\]|\\.)*")/)[1]);
  const hits = searchRecords(entries, { query, scope: 'task', taskId: 't1' });
  assert(hits.length >= 1, `the handed query finds the event: ${JSON.stringify(query)}`);
  const read = readEvent(entries, hits[0].id, { limit: 100_000 });
  assert(!read.error, `read resolves the hit id: ${read.error}`);
  assert(read.text.includes(body), 'the FULL elided body comes back out of the record');
});

await test('an elided body the record would CLIP promises nothing — the hole a slice of base64 left open', async () => {
  // eventText clips a data: URI or a long unbroken base64-ish run to a placeholder, so a search
  // for a slice of one returns ZERO hits. Promising that search is exactly the defect this
  // module exists to remove, and `retrievable:true` alone is not enough to make it true.
  const { createRunRecorder, searchRecords } = await import('../../history/run-record.mjs');
  const cases = [
    ['unbroken base64-ish blob', 'A'.repeat(3000)],
    ['data: URI', 'data:image/png;base64,' + 'Q'.repeat(2500)],
  ];
  for (const [what, body] of cases) {
    const rec = createRunRecorder({ app: 'anvil', principal: 'p' });
    await rec.start({ messages: [{ role: 'user', content: 'go' }] });
    rec.onEvent({ type: 'tool-call', name: 'shell', id: 'c1', args: {}, step: 0 });
    rec.onEvent({ type: 'tool-result', name: 'shell', id: 'c1', result: body, step: 0 });
    await rec.settled();

    const ref = shake([{ role: 'tool', tool_call_id: 'c1', content: body }], { retrievable: true }).messages[0].content;
    assert(!/"op":"search"/.test(ref), `${what}: the ref promises a search the record cannot serve:\n${ref.slice(0, 200)}`);
    assert(/GONE/.test(ref), `${what}: it must say the content is gone instead: ${ref.slice(0, 200)}`);

    // and the reason, demonstrated: a query built from that body finds nothing
    const q = body.slice(0, 24);
    eq(searchRecords([{ runId: 'r', record: rec }], { query: q, scope: 'project' }).length, 0,
      `${what}: sanity — the record really does not hold that text verbatim`);
  }

  // the CONTROL: ordinary text with the same shape of content still gets a working promise
  const prose = 'REPORT-HEADER line one\n' + Array.from({ length: 300 }, (_, i) => `row ${i} value`).join('\n');
  const okRef = shake([{ role: 'tool', tool_call_id: 'c2', content: prose }], { retrievable: true }).messages[0].content;
  assert(/"op":"search"/.test(okRef), `prose must still get the retrieval promise: ${okRef.slice(0, 160)}`);
});

// A3: a listing that ages into the shakeable region collapses to its count, not to "chars elided"
await test('shake collapses a stale listing to its entry count', () => {
  const list = Array.from({ length: 60 }, (_, i) => `- file-${i}.txt`).join('\n');
  const find = Array.from({ length: 40 }, (_, i) => `src/dir${i}/mod.py`).join('\n');
  const region = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'shell', arguments: '{"command":"ls -l"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: list },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'shell', arguments: '{"command":"find ."}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: find },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c3', function: { name: 'read', arguments: '{"path":"a.py"}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: 'def f():\n    return 1\n'.repeat(20) },
  ];
  const { messages } = shake(region, { minChars: 50 });
  assert(/^\[listing elided — 60 entries from `shell`/.test(messages[1].content), `ls -l → its count: ${messages[1].content.slice(0, 80)}`);
  assert(/^\[listing elided — 40 entries from `shell`/.test(messages[3].content), `find → its count: ${messages[3].content.slice(0, 80)}`);
  assert(/^\[tool output elided — \d+ chars/.test(messages[5].content), 'a file body is still the generic elision');
  const sh = { tool: 'shell' };
  eq(listingEntries('d .anvil\n- README.md\n- hello.py', sh), 3, 'a short ls -l counts too');
  eq(listingEntries('hello world\nthis is prose', sh), null, 'prose is not a listing');
  eq(listingEntries('a.txt  b.txt', sh), null, 'a one-line name list is not a listing (nothing to collapse)');
  eq(listingEntries('./a.py\n./lib/b.py', sh), 2, 'a find: one path per line');
  // only a shell result is a listing — the same SHAPE from read/recall/review is content, not a listing
  eq(listingEntries('- first item\n- second item\n- third item', { tool: 'read' }), null, 'a bulleted note read from a file is not a listing');
  eq(listingEntries('- first item\n- second item\n- third item'), null, 'no tool named → not a listing');
  eq(listingEntries('numpy==1.26.0\npandas>=2.0\nrequests', sh), null, 'a requirements file catted in the shell is not a listing');
  eq(listingEntries('PATH=/usr/bin\nHOME=/root', sh), null, 'an env dump is not a listing');
  eq(listingEntries('README.md\nhello.py\nnotes.txt', sh), null, 'bare names without a slash are not a path listing');
  // B6 (2026-09-17): `ls -R` directory blocks and the shell's cap trailer are listings too
  eq(listingEntries('src:\napp.js\nutil\n\nsrc/util:\na.js', sh), 3, 'ls -R blocks: the entries, not the headers');
  eq(listingEntries('.:\nREADME.md\ndocs\n\ndocs:\nguide.md', sh), 3, 'bare names count inside blocks (the block says where they are)');
  eq(JSON.stringify(listingShape('a/x.py\na/y.py\n[listing truncated: 2 of 900 entries shown — narrow the path, add -name / -maxdepth, or pipe through grep]', sh)), JSON.stringify({ entries: 900, shown: 2, truncated: true }), 'the trailer carries the real count');
  eq(listingEntries('a/x.py\na/y.py\n[listing truncated: 2 of 900 entries shown — narrow the path]', sh), 900, 'a capped listing collapses to the count it HAD');
  eq(listingShape('src:\napp.js', sh), null, 'a one-entry block is not a listing (nothing to collapse; `Results:` over a word must not be one)');
  eq(listingShape('Results:\nok', sh), null); eq(listingShape('Summary:\nPASS', sh), null);
  eq(listingShape('- read the file\n- edit it\n- run tests\n[exit 0]', sh), null, 'a bulleted note catted in the shell is prose, not an ls -l');
  eq(listingEntries('src/a.py\nsrc/b.py\n[exit 0]\n[hook] ls\nsrc\ntests', sh), 2, 'a post-hook block after the exit line is not the listing');
  eq(listingShape('Traceback:\n  x', sh), null, 'a header-looking line over prose is not a listing');
  eq(listingShape('src:\napp.js', { tool: 'read' }), null, 'shell only');
  // the REAL shape: the runner appends `[exit N]` (and an `[expect]` verdict) to every shell result — the
  // A3 fixtures above lack it, and the collapse never fired on a live run until this was pinned
  eq(listingEntries('src/a.py\nsrc/b.py\n[exit 0]', sh), 2, 'a find with the runner\'s exit line is still a listing');
  eq(listingEntries('src:\napp.js\nutil\n[exit 0]\n[expect] MET (exit 0) — exited 0', sh), 2, 'and with an expect verdict');
  eq(listingEntries('d .anvil\n- README.md\n[exit 0]', sh), 2, 'ls -l too');
  { const find = Array.from({ length: 40 }, (_, i) => `src/dir${i}/mod.py`).join('\n') + '\n[exit 0]';
    const region = [{ role: 'assistant', content: '', tool_calls: [{ id: 'r1', function: { name: 'shell', arguments: '{"command":"find ."}' } }] }, { role: 'tool', tool_call_id: 'r1', content: find }];
    const { messages } = shake(region, { minChars: 50 });
    assert(/^\[listing elided — 40 entries from `shell`/.test(messages[1].content), 'shake collapses a REAL shell listing: ' + messages[1].content.slice(0, 60)); }
  // an aged bulleted READ result keeps the generic elision (and its content is retrievable through the handle)
  const note = Array.from({ length: 30 }, (_, i) => `- step ${i}: read the file, then edit it carefully`).join('\n');
  const r2 = shake([
    { role: 'assistant', content: '', tool_calls: [{ id: 'r1', function: { name: 'read', arguments: '{"path":"notes.md"}' } }] },
    { role: 'tool', tool_call_id: 'r1', content: note },
    { role: 'assistant', content: '', tool_calls: [{ id: 'r2', function: { name: 'shell', arguments: '{"command":"ls -l"}' } }] },
    { role: 'tool', tool_call_id: 'r2', content: list },
  ], { minChars: 50, retrievable: true });
  assert(/^\[tool output elided — \d+ chars from `read`/.test(r2.messages[1].content), `a bulleted read result is the generic elision: ${r2.messages[1].content.slice(0, 60)}`);
  assert(/^\[listing elided — 60 entries from `shell`.*history \{"op":"search","query":/.test(r2.messages[3].content), `a retrievable listing keeps the history handle: ${r2.messages[3].content.slice(0, 160)}`);
});

await test('C2: old small results collapse once their total is worth it — before anything is dropped', async () => {
  const smallRes = (i) => ({ role: 'tool', tool_call_id: 'c' + i, content: 'line ' + i + ' ' + 'x'.repeat(120) });
  const turn = (i) => [{ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'shell', arguments: '{}' } }] }, smallRes(i)];
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
  for (let i = 0; i < 120; i++) msgs.push(...turn(i));
  msgs.push({ role: 'user', content: 'recent question' });
  const before = estimateTokens(msgs);
  const r = await compactConversation(msgs, { threshold: Math.floor(before * 0.8), keepRecentTokens: 400 });
  eq(r.method, 'shake', 'solved by collapsing small results — the older region was NOT dropped');
  assert(r.smallCollapsed > 50, 'many small results were cut: ' + r.smallCollapsed);
  assert(r.messages.some((m) => /… \[old result cut — \d+ chars\]$/.test(String(m.content))), 'a cut result says its full size');
  assert(r.messages.filter((m) => m.role === 'tool').length === 120, 'no tool result was removed — each keeps its call id, so no turn is orphaned');
  eq(r.messages[r.messages.length - 1].content, 'recent question', 'the recent context is untouched');
  assert(!r.messages.some((m) => '_small' in m), 'no private field rides to the provider');
  // below the aggregate, small results are left alone
  const few = [{ role: 'tool', content: 'x'.repeat(150) }, { role: 'tool', content: 'y'.repeat(150) }];
  eq(shakeSmall(few).collapsed, 0, 'two small results are not worth collapsing');
  // a cut result is never cut again
  const once = shakeSmall(Array.from({ length: 80 }, (_, i) => ({ role: 'tool', content: String(i) + 'z'.repeat(150) })), { aggregateTokens: 10 });
  eq(shakeSmall(once.messages, { aggregateTokens: 10 }).collapsed, 0, 'a second pass finds nothing to cut');
});

await test('Hermes verbatim user-message rule: every owner user message survives summarize, drop, and re-compaction byte-for-byte', async () => {
  const u1 = 'NEVER modify config/prod.json or drop existing migrations.';
  const u2 = 'Also keep all error codes uppercase (E_AUTH, E_QUOTA).';
  const u3 = 'Now finish the handler and run the tests.';
  const coord = '[coordination] Working context for this run\n\n## memory';
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: u1 },
    { role: 'user', content: coord },
    { role: 'assistant', content: 'working on it ' + big(20_000) },
    { role: 'user', content: u2 },
    { role: 'assistant', content: 'still working ' + big(20_000) },
    { role: 'user', content: u3 },
    { role: 'assistant', content: 'ok' },
  ];

  let summarizedInput = null;
  const r = await compactConversation(msgs, {
    threshold: 4_000,
    keepRecentTokens: 200,
    summarize: async (older) => { summarizedInput = older; return 'earlier assistant work summarized'; },
  });
  eq(r.method, 'summarize', 'summarized');
  eq(r.preservedUsers, 2, 'two older owner user turns preserved');
  // Every owner user turn survives byte-for-byte, in order, and was NOT handed to summarize().
  const ownerContents = r.messages.filter((m) => m.role === 'user' && !m.content.startsWith('[coordination]')).map((m) => m.content);
  eq(JSON.stringify(ownerContents), JSON.stringify([u1, u2, u3]), 'all owner user messages survived verbatim in order');
  assert(summarizedInput.every((m) => m.content !== u1 && m.content !== u2), 'owner user messages were not sent to the summarizer');
  assert(summarizedInput.some((m) => m.content === coord), '[coordination] user turn WAS compacted');

  // Second compaction pass: owner user messages still survive byte-for-byte, previous summary folds in.
  const msgs2 = [...r.messages, { role: 'assistant', content: 'more work ' + big(25_000) }, { role: 'user', content: 'final check' }];
  let summarized2 = null;
  const r2 = await compactConversation(msgs2, {
    threshold: 4_000,
    keepRecentTokens: 200,
    summarize: async (older) => { summarized2 = older; return 'folded summary 2'; },
  });
  const ownerContents2 = r2.messages.filter((m) => m.role === 'user' && !m.content.startsWith('[coordination]')).map((m) => m.content);
  eq(JSON.stringify(ownerContents2), JSON.stringify([u1, u2, u3, 'final check']), 'second compaction still preserves every owner user message byte-for-byte');
  assert(summarized2.some((m) => /earlier assistant work summarized/.test(m.content || '')), 'prior summary was folded instead of stacking');

  // Drop path (no summarizer): owner user messages still survive verbatim.
  const dropped = await compactConversation(msgs, { threshold: 4_000, keepRecentTokens: 200 });
  eq(dropped.method, 'drop', 'drop path');
  const dropOwners = dropped.messages.filter((m) => m.role === 'user' && !m.content.startsWith('[coordination]')).map((m) => m.content);
  eq(JSON.stringify(dropOwners), JSON.stringify([u1, u2, u3]), 'drop path preserves every owner user message verbatim');
});

if (failures.length) {
  console.error(`compaction: ${passed} passed, ${failures.length} FAILED`);
  for (const f of failures) console.error(`  FAIL ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log(`sys/ai/compaction conformance: ${passed}/${passed} passed`);
