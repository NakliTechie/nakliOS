// Zero-dependency structural symbol and call-edge extractor for browser-native CodeGraph.
// Supports JS/TS/ESM, Python, Go, and Rust with exact line spans and source blocks.

const EXT_LANG = Object.freeze({
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  go: 'go',
  rs: 'rust',
});

const CALL_IGNORE = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'sizeof',
  'new', 'await', 'yield', 'throw', 'delete', 'void', 'super', 'import',
  'export', 'function', 'class', 'else', 'elif', 'match', 'loop', 'fn',
  'func', 'def', 'print', 'len', 'range', 'str', 'int', 'float', 'bool',
  'list', 'dict', 'set', 'tuple', 'String', 'Number', 'Boolean', 'Array',
  'Object', 'Map', 'Set', 'Promise', 'Error', 'RegExp', 'Date', 'Math',
  'JSON', 'console', 'assert', 'describe', 'it', 'test', 'expect',
]);

export function languageForPath(path) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(path || ''));
  return m ? (EXT_LANG[m[1].toLowerCase()] || null) : null;
}

function findBraceBlockEnd(lines, startIdx) {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    let inStr = null;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (inStr) {
        if (c === '\\') { j++; continue; }
        if (c === inStr) inStr = null;
        continue;
      }
      if (c === '/' && line[j + 1] === '/') break;
      if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
      if (c === '{') { depth++; seenOpen = true; }
      else if (c === '}') {
        depth--;
        if (seenOpen && depth <= 0) return i;
      }
    }
    // Single-line arrow or expression with no braces
    if (!seenOpen && i > startIdx) return startIdx;
  }
  return Math.min(lines.length - 1, startIdx + 20);
}

function findPythonBlockEnd(lines, startIdx) {
  const baseIndent = (lines[startIdx].match(/^(\s*)/)?.[1] || '').length;
  let end = startIdx;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = (lines[i].match(/^(\s*)/)?.[1] || '').length;
    if (indent <= baseIndent) break;
    end = i;
  }
  return end;
}

function extractCallsFromLines(lines, startIdx, endIdx, ownName) {
  const calls = [];
  const seen = new Set();
  const re = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  for (let i = startIdx; i <= endIdx && i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      const name = m[1];
      if (i === startIdx && name === ownName) continue;
      if (CALL_IGNORE.has(name) || name.length < 2) continue;
      const key = `${name}:${i + 1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ calleeName: name, line: i + 1 });
    }
  }
  return calls;
}

const METHOD_IGNORE = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'function',
  'class', 'constructor', 'new', 'typeof', 'void', 'delete', 'await',
  'throw', 'try', 'finally', 'with', 'do', 'case', 'default', 'export', 'import',
]);

function extractJsTs(lines, file, repo, language) {
  const nodes = [];
  const imports = [];
  const calls = [];
  const seenSpan = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const imp = /^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/.exec(line)
      || /^\s*import\s+['"]([^'"]+)['"]/.exec(line)
      || /\brequire\(\s*['"]([^'"]+)['"]\s*\)/.exec(line);
    if (imp) {
      imports.push({ file, specifier: imp[1], line: i + 1 });
      continue;
    }

    let name = null;
    let kind = null;
    const fnDecl = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
    const arrowDecl = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line);
    const classDecl = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/.exec(line);
    // Class methods & object-literal methods: `async handle(point, ctx) {` or `get foo() {`
    const methodDecl = /^\s*(?:(?:public|private|protected|static|readonly|override)\s+)*(?:async\s+)?(?:get\s+|set\s+)?\*?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::\s*[^={]+)?\{/.exec(line);
    // Object-literal property arrow/function: `explore: async (args) => {` or `explore: function(args) {`
    const propFnDecl = /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\s*\*?\s*\(|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.exec(line);

    if (fnDecl) { name = fnDecl[1]; kind = 'function'; }
    else if (arrowDecl) { name = arrowDecl[1]; kind = 'function'; }
    else if (classDecl) { name = classDecl[1]; kind = 'class'; }
    else if (propFnDecl && !METHOD_IGNORE.has(propFnDecl[1])) { name = propFnDecl[1]; kind = 'method'; }
    else if (methodDecl && !METHOD_IGNORE.has(methodDecl[1])) { name = methodDecl[1]; kind = 'method'; }

    if (!name) continue;
    const spanKey = `${name}:${i + 1}`;
    if (seenSpan.has(spanKey)) continue;
    seenSpan.add(spanKey);

    const endIdx = findBraceBlockEnd(lines, i);
    const id = `${repo}::${file}::${name}:${i + 1}`;
    const source = lines.slice(i, endIdx + 1).join('\n');
    nodes.push({
      id,
      repo,
      file,
      name,
      kind,
      language,
      startLine: i + 1,
      endLine: endIdx + 1,
      signature: line.trim().slice(0, 140),
      source,
    });
    for (const c of extractCallsFromLines(lines, i, endIdx, name)) {
      calls.push({ fromId: id, ...c });
    }
  }
  return { nodes, imports, calls };
}

function extractPython(lines, file, repo) {
  const nodes = [];
  const imports = [];
  const calls = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const imp = /^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/.exec(line);
    if (imp) { imports.push({ file, specifier: imp[1] || imp[2], line: i + 1 }); continue; }
    const defM = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    const clsM = /^\s*class\s+([A-Za-z_]\w*)\b/.exec(line);
    const name = defM?.[1] || clsM?.[1];
    const kind = defM ? 'function' : clsM ? 'class' : null;
    if (!name) continue;
    const endIdx = findPythonBlockEnd(lines, i);
    const id = `${repo}::${file}::${name}:${i + 1}`;
    nodes.push({
      id, repo, file, name, kind, language: 'python',
      startLine: i + 1, endLine: endIdx + 1,
      signature: line.trim().slice(0, 140),
      source: lines.slice(i, endIdx + 1).join('\n'),
    });
    for (const c of extractCallsFromLines(lines, i, endIdx, name)) {
      calls.push({ fromId: id, ...c });
    }
  }
  return { nodes, imports, calls };
}

function extractGo(lines, file, repo) {
  const nodes = [];
  const imports = [];
  const calls = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const imp = /^\s*import\s+"([^"]+)"/.exec(line);
    if (imp) { imports.push({ file, specifier: imp[1], line: i + 1 }); continue; }
    const fnM = /^\s*func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
    const typeM = /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/.exec(line);
    const name = fnM?.[2] || typeM?.[1];
    const kind = fnM ? (fnM[1] ? 'method' : 'function') : typeM ? 'type' : null;
    if (!name) continue;
    const endIdx = findBraceBlockEnd(lines, i);
    const id = `${repo}::${file}::${name}:${i + 1}`;
    nodes.push({
      id, repo, file, name, kind, language: 'go',
      startLine: i + 1, endLine: endIdx + 1,
      signature: line.trim().slice(0, 140),
      source: lines.slice(i, endIdx + 1).join('\n'),
    });
    for (const c of extractCallsFromLines(lines, i, endIdx, name)) {
      calls.push({ fromId: id, ...c });
    }
  }
  return { nodes, imports, calls };
}

function extractRust(lines, file, repo) {
  const nodes = [];
  const imports = [];
  const calls = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const useM = /^\s*(?:pub\s+)?use\s+([^;]+);/.exec(line);
    if (useM) { imports.push({ file, specifier: useM[1].trim(), line: i + 1 }); continue; }
    const fnM = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
    const typeM = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
    const name = fnM?.[1] || typeM?.[1];
    const kind = fnM ? 'function' : typeM ? 'type' : null;
    if (!name) continue;
    const endIdx = findBraceBlockEnd(lines, i);
    const id = `${repo}::${file}::${name}:${i + 1}`;
    nodes.push({
      id, repo, file, name, kind, language: 'rust',
      startLine: i + 1, endLine: endIdx + 1,
      signature: line.trim().slice(0, 140),
      source: lines.slice(i, endIdx + 1).join('\n'),
    });
    for (const c of extractCallsFromLines(lines, i, endIdx, name)) {
      calls.push({ fromId: id, ...c });
    }
  }
  return { nodes, imports, calls };
}

export function extractFileGraph(path, content, { repo = 'workspace' } = {}) {
  const file = String(path || '').replace(/\\/g, '/').replace(/^\.?\//, '');
  const language = languageForPath(file);
  if (!language) return { language: null, nodes: [], imports: [], calls: [] };
  const lines = String(content ?? '').split('\n');

  if (language === 'javascript' || language === 'typescript') {
    return { language, ...extractJsTs(lines, file, repo, language) };
  }
  if (language === 'python') return { language, ...extractPython(lines, file, repo) };
  if (language === 'go') return { language, ...extractGo(lines, file, repo) };
  if (language === 'rust') return { language, ...extractRust(lines, file, repo) };
  return { language: null, nodes: [], imports: [], calls: [] };
}
