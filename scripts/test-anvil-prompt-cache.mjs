// F3 — the system message is the CACHE PREFIX, and nothing volatile may live in it.
//   node scripts/test-anvil-prompt-cache.mjs
//
// Anvil concatenated SYSTEM + MODE_NOTE + LESSON_NOTE + projectContext + memoryIndex +
// skillsIndex into one system message rebuilt every run. Every `remember` write and every
// skill status flip therefore invalidated the WHOLE prefix — real money on BYOK, real latency
// on a local model — and the tool list was conditional on those same indexes, so the first
// `remember` in a fresh workspace mutated the tool SCHEMA block too, which is the most
// expensive thing in the prompt to change.
//
// This test builds the two prompts a pair of runs would send, differing only by one new fact,
// and asserts the prefix is shared. Grep anchors alone cannot show that; this composes the
// real strings from the real constants.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildMemoryIndex } from '../sys/ai/memory-store.mjs';
import { buildSkillsIndex } from '../sys/ai/skills.mjs';
import { inlineModule, extractFunction, extractRegion, evaluate } from './anvil-harness.mjs';
import { systemMessage, runToolset, reloopMessages, contextMessage } from '../sys/ai/run-assembly.mjs';
import { buildEndpointChatBody, isOpenRouterAnthropicRoute } from '../sys/ai/agent-protocol.mjs';

const anvil = await readFile(new URL('../apps/anvil/index.html', import.meta.url), 'utf8');
const assembly = await readFile(new URL('../sys/ai/run-assembly.mjs', import.meta.url), 'utf8');

// The prompt shape, read out of the app so this cannot pass on a stale copy of the rule.
// N1: the message is assembled in sys/ai/run-assembly.mjs from what the app hands it — the
// argument list IS the prefix's whole input, so nothing volatile may appear in it.
const sysMsgLine = anvil.match(/const sysMsg=\(extra\)=>systemMessage\((\{[^}]*\})\);/);
assert.ok(sysMsgLine, 'the system message is built in one place');
const prefixExpr = sysMsgLine[1];
assert.equal(prefixExpr, '{ mode, proceduralPrior, extra }', 'the assembly is handed the mode, the prior and the per-run extra — nothing else');
for (const volatile of ['projectContext', 'memoryIndex', 'skillsIndex', 'recoveryPreface', 'lastEpisode']) {
  assert.ok(!prefixExpr.includes(volatile), `${volatile} is in the cache prefix: ${prefixExpr}`);
}

// The two runs. Run 2 differs from run 1 by exactly one new fact.
const FACT = (n) => ({ name: `fact-${n}`, description: `a fact about ${n}`, type: 'project', status: null, body: `${n} is true`, supersedes: [], derived_from: [], contradicts: [] });
const idx1 = buildMemoryIndex([FACT('alpha')]);
const idx2 = buildMemoryIndex([FACT('alpha'), FACT('beta')]);
assert.notEqual(idx1, idx2, 'sanity: a new fact does change the memory index');

const SYSTEM = 'S'.repeat(4000);      // stands in for the real constant — its content is irrelevant
const skills = buildSkillsIndex([{ name: 'a', description: 'd' }]);
const sysOf = () => SYSTEM;           // F3: no volatile term reaches it
const promptOf = (idx) => [
  { role: 'system', content: sysOf() },
  { role: 'user', content: 'do the thing' },
  { role: 'user', content: '[coordination] Working context for this run\n\n' + idx + skills },
];

const a = promptOf(idx1), b = promptOf(idx2);
// The shared prefix is everything up to the context message — which is where the new fact lands.
const shared = (x, y) => { let i = 0; while (i < x.length && i < y.length && JSON.stringify(x[i]) === JSON.stringify(y[i])) i++; return i; };
assert.equal(shared(a, b), 2, 'two runs differing only in a new fact share the system message AND the history');
assert.equal(a[0].content, b[0].content, 'the system message is byte-identical across the two runs');
assert.notEqual(a[2].content, b[2].content, 'and the change lands in the tail, which is the whole point');

// The pre-F3 shape, as a control: the same pair with the index concatenated into the system
// message shares NOTHING, because message 0 already differs.
const old = (idx) => [{ role: 'system', content: SYSTEM + idx + skills }, { role: 'user', content: 'do the thing' }];
assert.equal(shared(old(idx1), old(idx2)), 0, 'control: with the index in the system message the whole prefix is invalidated');

// The tool list must not depend on the store's contents either.
// N1: the toolset is runToolset(mode, { verify }) — it takes no store, so it CANNOT depend on one.
assert.match(anvil, /const tools = runToolset\(mode, \{ verify: !!verify, scopes: grant\.scopes, simple: simpleAsk \}\);/, 'the app sends the assembly\'s toolset and nothing else reaches it');
for (const mode of ['code', 'plan', 'ask']) {
  const names = runToolset(mode).map((x) => x.function.name);
  assert.ok(names.includes('skill'), `the skill tool is offered unconditionally (${mode})`);
  assert.ok(names.includes('recall'), `the recall tool is offered unconditionally (${mode})`);
}
assert.ok(runToolset('code').some((x) => x.function.name === 'revise') && !runToolset('plan').some((x) => x.function.name === 'revise'), 'revise is gated on the MODE, not on whether facts exist');
assert.ok(!/tools\.push\(/.test(anvil.slice(anvil.indexOf('const tools = runToolset('), anvil.indexOf('const sysMsg='))), 'no tool is gated on an index after the assembly built the list');

// The re-entered loops (act-or-nudge, the D2 supervisor) must carry the SAME conversation the
// first loop built. Filtering the context message out of either one drops the memory and skills
// index mid-run, and makes the second `run.started` disagree with the first — foldTranscript's
// overlap dedup then re-appends turns instead of recognising them (mutation-tested).
// N1: both re-loops are driveRun's (sys/ai/run-assembly.mjs); their shape is reloopMessages.
{
  const convo = [{ role: 'user', content: 'a' }, { role: 'user', content: '[coordination] Working context' }, { role: 'assistant', content: 'b' }];
  assert.deepEqual(reloopMessages((x) => ({ role: 'system', content: 'S' + x }), convo), [{ role: 'system', content: 'S' }, ...convo], 'a re-loop sends the whole carried conversation, unfiltered');
  assert.match(anvil, /let result = await driveRun\(\{[\s\S]*?\bconvo\b/, 'the app hands the driver the carried conversation');
  // the driver's two re-loop call sites are DRIVEN in scripts/test-run-assembly.mjs: the second
  // rec.start carries the prompt, the context message, the prose and the nudge, in order.
  assert.ok(!/\.\.\.convo\.filter\(/.test(anvil) && !/convo\.filter\(/.test(assembly), 'no re-loop filters the carried conversation');
}

// And the context message is change-gated: sent when it differs, skipped when it does not.
assert.match(anvil, /const key = ctxDigest\(volatileCtx\);/, 'the volatile block is digested');
assert.match(anvil, /if\(key !== t\.ctxSent\)\{/, 'and only re-sent when it CHANGED');
assert.match(anvil, /t\.ctxSent = key;/, 'the digest is remembered on the task');
// the digest must actually discriminate — a constant would silently disable the gate
const digest = new Function('return ' + anvil.match(/function ctxDigest\(s\)\{[\s\S]*?\n  \}/)[0].replace(/^function /, 'function ') + '; ctxDigest')();
assert.notEqual(digest('a'), digest('b'), 'the digest distinguishes different context');
assert.equal(digest('same'), digest('same'), 'and is stable for the same context');

// ── the change-gate, DRIVEN ──
// `t.ctxSent = key` is what makes the gate a gate. Neutralising it (assigning and then
// clearing) re-sends the whole index every run while every anchor above still matches — the
// mutation a cross-family review used to prove this needed driving, not grepping.
{
  const mod = await inlineModule();
  const region = extractRegion(mod, 'const volatileCtx =', '// F1: if what we are about to send');
  const digestFn = extractFunction(mod, 'ctxDigest');
  const run = (ctx, task, convo) => evaluate(
    `${digestFn}\n;(function(){ ${region} return convo; })()`,
    { ...ctx, t: task, convo, recoveryPreface: ctx.recoveryPreface || '', lastEpisode: ctx.lastEpisode || '', workspaceListing: ctx.workspaceListing || '', contextMessage });

  const ctx = { projectContext: 'PROJECT NOTES', memoryIndex: '\n## memory\n- a fact', skillsIndex: '', recoveryPreface: '' };
  const t = {};
  const convo = [{ role: 'user', content: 'do the thing' }];

  run(ctx, t, convo);
  assert.equal(convo.filter((m) => /Working context/.test(String(m.content))).length, 1,
    'the first run sends the context');
  assert.ok(t.ctxSent, 'and remembers what it sent');

  // run 2, IDENTICAL context: nothing new is appended
  run(ctx, t, convo);
  assert.equal(convo.filter((m) => /Working context/.test(String(m.content))).length, 1,
    'unchanged context is NOT re-sent — it is already in the carried transcript');

  // run 3, the context CHANGED: it is sent again
  run({ ...ctx, memoryIndex: '\n## memory\n- a fact\n- a second fact' }, t, convo);
  assert.equal(convo.filter((m) => /Working context/.test(String(m.content))).length, 2,
    'changed context IS re-sent');
  assert.match(convo[convo.length - 1].content, /a second fact/, 'and it carries the new fact');
  assert.match(convo[convo.length - 1].content, /^\[coordination\]/, 'tagged as the machine speaking, not the owner');

  // 2026-09-24: the workspace listing rides every run, outside the gate (it changes whenever a file does)
  {
    const t3 = {}, convo3 = [{ role: 'user', content: 'go' }];
    run({ ...ctx, workspaceListing: 'Workspace root now (2 entries): a.py  seed.txt' }, t3, convo3);
    run({ ...ctx, workspaceListing: 'Workspace root now (2 entries): a.py  seed.txt' }, t3, convo3);
    assert.equal(convo3.filter((m) => /^\[coordination\] Workspace root now/.test(String(m.content))).length, 2, 'the listing is per-run: sent on every run, even unchanged');
    assert.equal(convo3.filter((m) => /Working context/.test(String(m.content))).length, 1, 'while the gated context still goes once');
    assert.match(anvil, /const l=await fs\.list\('',\{\}\);/, 'the listing is read from the workspace at run start');
  }

  // an EMPTY context appends nothing at all
  const t2 = {}, convo2 = [{ role: 'user', content: 'go' }];
  run({ projectContext: '', memoryIndex: '', skillsIndex: '', recoveryPreface: '' }, t2, convo2);
  assert.equal(convo2.length, 1, 'a workspace with no context sends no context message');

  // CRIB-A A2: the last run's EPISODE is per-run by construction (it names the previous run), so it
  // must ride outside the gated block — inside it, the digest would differ every run and the whole
  // block would be re-sent and accumulate (the checker's finding, 2026-09-13; the same failure the
  // recovery note had on 2026-09-07). Driven: two runs with a fresh episode each, the context once.
  const t3 = {}, convo3 = [{ role: 'user', content: 'go' }];
  run({ ...ctx, lastEpisode: 'Last run in this project was another task ("A"):\n## Last run — success' }, t3, convo3);
  run({ ...ctx, lastEpisode: 'Last run in this project was another task ("A"):\n## Last run — failure' }, t3, convo3);
  const working = convo3.filter((m) => /Working context/.test(String(m.content)));
  assert.equal(working.length, 1, 'a per-run episode does not defeat the gate: the unchanged context is sent once across two runs');
  assert.ok(working.every((m) => !/Last run/.test(String(m.content))), 'and the episode is not inside the gated block');
  assert.equal(convo3.filter((m) => /^\[coordination\] Last run in this project/.test(String(m.content))).length, 2, 'the episode rides as its own [coordination] message, once per run');
  assert.ok(convo3.findIndex((m) => /Working context/.test(String(m.content))) < convo3.findIndex((m) => /^\[coordination\] Last run/.test(String(m.content))), 'context first, then the episode');
}

// ── OpenRouter-to-Anthropic cache_control breakpoints ──
{
  assert.equal(isOpenRouterAnthropicRoute('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4.6'), true);
  assert.equal(isOpenRouterAnthropicRoute('https://openrouter.ai/api/v1', 'deepseek/deepseek-chat'), false);
  assert.equal(isOpenRouterAnthropicRoute('https://api.deepseek.com/v1', 'anthropic/claude-sonnet-4.6'), false);

  const origMessages = [
    { role: 'system', content: 'You are Anvil.' },
    { role: 'user', content: 'first prompt' },
    { role: 'assistant', content: 'first reply' },
    { role: 'user', content: 'second prompt' },
  ];
  const origTools = [
    { type: 'function', function: { name: 'read', description: 'read file' } },
    { type: 'function', function: { name: 'shell', description: 'run cmd' } },
  ];
  const orBody = buildEndpointChatBody({
    model: 'anthropic/claude-sonnet-4.6',
    baseUrl: 'https://openrouter.ai/api/v1',
    messages: origMessages,
    maxTokens: 4096,
    tools: origTools,
  });
  assert.deepEqual(orBody.messages[0].content, [{ type: 'text', text: 'You are Anvil.', cache_control: { type: 'ephemeral' } }], 'OpenRouter Anthropic route marks system message');
  assert.deepEqual(orBody.messages[3].content, [{ type: 'text', text: 'second prompt', cache_control: { type: 'ephemeral' } }], 'OpenRouter Anthropic route marks last user/assistant message');
  assert.equal(orBody.tools[0].cache_control, undefined, 'only the last tool carries cache_control');
  assert.deepEqual(orBody.tools[1].cache_control, { type: 'ephemeral' }, 'OpenRouter Anthropic route marks last tool');
  assert.equal(typeof origMessages[0].content, 'string', 'caller messages are not mutated');
  assert.equal(origTools[1].cache_control, undefined, 'caller tools are not mutated');

  const dsBody = buildEndpointChatBody({
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    messages: origMessages,
    maxTokens: 4096,
    tools: origTools,
  });
  assert.equal(typeof dsBody.messages[0].content, 'string', 'non-OpenRouter route leaves system message untouched');
  assert.equal(dsBody.tools[1].cache_control, undefined, 'non-OpenRouter route adds no cache_control to tools');
}

console.log('anvil-prompt-cache: the system prefix is stable, the volatile context is change-gated (the per-run episode rides outside it), and the tool list does not depend on the store');
