// Paged tool-result handles (codegraff pattern #1: read_tool_result).
//
// Oversized tool outputs are stored out-of-band under a compact handle with byte/line
// counts and a short preview. The model pages through slices on demand via
// `read_tool_result`, avoiding context bloat and keeping Anvil's prompt cache stable.

export const DEFAULT_MAX_INLINE_BYTES = 12 * 1024;
export const DEFAULT_MAX_INLINE_LINES = 200;
export const DEFAULT_PREVIEW_LINES = 12;

function byteSize(str) {
  return new TextEncoder().encode(str).length;
}

export function readToolResultTool() {
  return {
    type: 'function',
    function: {
      name: 'read_tool_result',
      description:
        'Read a slice of a paged tool output handle returned when a previous tool result exceeded the inline size limit.',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string', description: 'The tool-result handle id (e.g. tr_1).' },
          offset: { type: 'integer', description: '0-based starting line (or byte offset when mode="bytes"). Default 0.' },
          limit: { type: 'integer', description: 'Maximum lines (or bytes) to return. Default 100.' },
          mode: { type: 'string', enum: ['lines', 'bytes'], description: 'Paging unit. Default "lines".' },
        },
        required: ['handle'],
      },
    },
  };
}

export function createToolResultStore({
  maxInlineBytes = DEFAULT_MAX_INLINE_BYTES,
  maxInlineLines = DEFAULT_MAX_INLINE_LINES,
  previewLines = DEFAULT_PREVIEW_LINES,
  maxStoredHandles = 200,
} = {}) {
  const store = new Map();
  let nextId = 1;

  function maybeSpill(toolName, rawText, { callId = null } = {}) {
    const text = String(rawText ?? '');
    const bytes = byteSize(text);
    const linesArr = text.length === 0 ? [] : text.split('\n');
    const lines = linesArr.length;

    if (bytes <= maxInlineBytes && lines <= maxInlineLines) {
      return { spilled: false, handleId: null, bytes, lines, text };
    }

    const handleId = `tr_${nextId++}`;
    if (store.size >= maxStoredHandles) {
      const oldest = store.keys().next().value;
      if (oldest) store.delete(oldest);
    }
    store.set(handleId, {
      handleId,
      toolName: String(toolName || 'tool'),
      callId: callId ? String(callId) : null,
      text,
      lines: linesArr,
      totalLines: lines,
      totalBytes: bytes,
    });

    const preview = linesArr.slice(0, previewLines).join('\n');
    const compact = [
      `[tool_result paged: handle=${handleId} tool=${toolName || 'tool'} lines=${lines} bytes=${bytes}]`,
      preview ? `Preview (first ${Math.min(previewLines, lines)} lines):\n${preview}` : '',
      `Use read_tool_result({ handle: "${handleId}", offset: 0, limit: 100 }) to page through the full output.`,
    ].filter(Boolean).join('\n');

    return {
      spilled: true,
      handleId,
      bytes,
      lines,
      preview,
      text: compact,
    };
  }

  function readSlice(handleId, { offset = 0, limit = 100, mode = 'lines' } = {}) {
    const entry = store.get(String(handleId || ''));
    if (!entry) {
      return { ok: false, error: `Unknown or expired tool-result handle "${handleId}".` };
    }
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (mode === 'bytes') {
      const maxChars = Math.max(1, Math.min(64 * 1024, Math.floor(Number(limit) || 4096)));
      const content = entry.text.slice(start, start + maxChars);
      const nextOffset = start + content.length;
      return {
        ok: true,
        handleId: entry.handleId,
        mode: 'bytes',
        totalLines: entry.totalLines,
        totalBytes: entry.totalBytes,
        offset: start,
        returned: content.length,
        hasMore: nextOffset < entry.text.length,
        nextOffset,
        content,
      };
    }

    const maxLines = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    const slice = entry.lines.slice(start, start + maxLines);
    const nextOffset = start + slice.length;
    return {
      ok: true,
      handleId: entry.handleId,
      mode: 'lines',
      totalLines: entry.totalLines,
      totalBytes: entry.totalBytes,
      offset: start,
      returned: slice.length,
      hasMore: nextOffset < entry.totalLines,
      nextOffset,
      content: slice.join('\n'),
    };
  }

  function listHandles() {
    return [...store.values()].map(({ handleId, toolName, callId, totalLines, totalBytes }) => ({
      handleId,
      toolName,
      callId,
      totalLines,
      totalBytes,
    }));
  }

  function clear() {
    store.clear();
  }

  return Object.freeze({
    maybeSpill,
    readSlice,
    listHandles,
    clear,
  });
}
