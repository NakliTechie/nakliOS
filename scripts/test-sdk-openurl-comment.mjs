// Criterion for A01 self-hosting task: fix the stale "signed in" comment above
// experimental_openUrl in sdk/naklios.js (workplan.md line 218; history.md Decision 2026-11-13).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const src = await readFile(new URL('../sdk/naklios.js', import.meta.url), 'utf8');
const idx = src.indexOf('experimental_openUrl: function');
assert.ok(idx > 0, 'experimental_openUrl must exist in sdk/naklios.js');

// Inspect the comment block immediately preceding experimental_openUrl (up to 600 chars before it).
const before = src.slice(Math.max(0, idx - 600), idx);
const commentLines = before.split('\n').slice(-6).join('\n');

assert.ok(!/signed in with the person's Chrome/i.test(commentLines),
  `stale "signed in" claim must be removed from experimental_openUrl comment:\n${commentLines}`);
assert.ok(/light browsing|credentialless|no cookies|normal tab/i.test(commentLines),
  `experimental_openUrl comment must describe light browsing / credentialless iframe or normal tab:\n${commentLines}`);

console.log('test-sdk-openurl-comment: PASS');
