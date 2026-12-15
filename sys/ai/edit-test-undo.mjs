// Single "edit, test, undo on failure" tool (Turnpack `ship` pattern).
//
// Applies edits across one or more files, runs a verification command, and
// restores every touched file to its exact pre-image if any edit or check fails.
// Caveat: external side effects of the check command itself are not undone.

export function editTestUndoTool() {
  return {
    type: 'function',
    function: {
      name: 'edit_and_verify',
      description:
        'Apply one or more exact-text file edits, run a check command, and automatically restore every edited file if the check fails.',
      parameters: {
        type: 'object',
        properties: {
          edits: {
            type: 'array',
            description: 'List of file edits to apply before running the check.',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Workspace-relative file path.' },
                oldText: { type: 'string', description: 'Exact text to replace. Omit or pass empty string with create:true for a new file.' },
                newText: { type: 'string', description: 'Replacement text (or full content when creating a file).' },
                create: { type: 'boolean', description: 'Set true to create a new file.' },
              },
              required: ['path', 'newText'],
            },
          },
          checkCommand: {
            type: 'string',
            description: 'Verification command to run after applying edits (exit 0 keeps edits; non-zero restores all files).',
          },
        },
        required: ['edits', 'checkCommand'],
      },
    },
  };
}

/**
 * Pure/injected transactional edit-test-undo runner.
 * `readFile(path)` returns string | null (null when absent).
 * `writeFile(path, content)` writes content.
 * `removeFile(path)` deletes a newly created file on rollback.
 * `runCheck(command)` returns `{ exitCode, output }`.
 */
export async function runEditTestUndo({
  edits = [],
  checkCommand = '',
  readFile,
  writeFile,
  removeFile,
  runCheck,
} = {}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, phase: 'validate', rolledBack: false, error: 'At least one edit is required.' };
  }
  if (!String(checkCommand || '').trim()) {
    return { ok: false, phase: 'validate', rolledBack: false, error: 'checkCommand is required.' };
  }

  const preImages = new Map(); // path -> string | null
  const appliedPaths = [];

  async function rollback() {
    const restored = [];
    for (const [path, prev] of preImages.entries()) {
      if (prev === null) {
        if (typeof removeFile === 'function') await removeFile(path);
      } else {
        await writeFile(path, prev);
      }
      restored.push(path);
    }
    return restored;
  }

  try {
    for (const edit of edits) {
      const p = String(edit?.path || '').trim();
      if (!p) throw new Error('Edit is missing a file path.');

      if (!preImages.has(p)) {
        const existing = await readFile(p);
        preImages.set(p, existing == null ? null : String(existing));
      }

      const current = await readFile(p);
      if (edit.create) {
        if (current != null) throw new Error(`Cannot create "${p}": file already exists.`);
        await writeFile(p, String(edit.newText ?? ''));
      } else {
        if (current == null) throw new Error(`Cannot edit "${p}": file does not exist.`);
        const oldText = String(edit.oldText ?? '');
        if (!oldText) throw new Error(`Edit for "${p}" requires non-empty oldText.`);
        const idx = current.indexOf(oldText);
        if (idx === -1) throw new Error(`oldText not found in "${p}".`);
        const next = current.slice(0, idx) + String(edit.newText ?? '') + current.slice(idx + oldText.length);
        await writeFile(p, next);
      }
      if (!appliedPaths.includes(p)) appliedPaths.push(p);
    }
  } catch (err) {
    const restoredFiles = await rollback();
    return {
      ok: false,
      phase: 'edit',
      rolledBack: true,
      restoredFiles,
      error: err?.message || String(err),
    };
  }

  let checkResult;
  try {
    checkResult = await runCheck(String(checkCommand));
  } catch (err) {
    const restoredFiles = await rollback();
    return {
      ok: false,
      phase: 'check',
      rolledBack: true,
      restoredFiles,
      error: err?.message || String(err),
      checkOutput: err?.message || String(err),
    };
  }

  const exitCode = Number(checkResult?.exitCode ?? 1);
  const checkOutput = String(checkResult?.output ?? '');

  if (exitCode !== 0) {
    const restoredFiles = await rollback();
    return {
      ok: false,
      phase: 'check',
      rolledBack: true,
      exitCode,
      restoredFiles,
      checkOutput,
    };
  }

  return {
    ok: true,
    phase: 'verified',
    rolledBack: false,
    exitCode: 0,
    changedFiles: appliedPaths,
    checkOutput,
  };
}
