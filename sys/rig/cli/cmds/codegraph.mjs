// Native `cg` / `codegraph` CLI command for NakliOS's Rig shell (Forge + Anvil).
// Runs 100% in the browser over Rig fileops — zero Docker, zero local daemon.

import { lineData } from '../command-streams.mjs';
import {
  CODEGRAPH_INDEX_PATH,
  indexWorkspace,
  loadOrIndexWorkspace,
} from '../../../codegraph/index.mjs';

const HELP_TEXT = [
  'cg — native NakliOS CodeGraph CLI (zero Docker)',
  '',
  'Usage:',
  '  cg index [path] [--repo <name>] [--json]',
  '  cg explore <query...> [--repo <name>] [--limit <n>] [--json]',
  '  cg node <symbol> [--file <path>] [--repo <name>] [--json]',
  '  cg callers <symbol> [--repo <name>] [--limit <n>] [--json]',
  '  cg callees <symbol> [--repo <name>] [--limit <n>] [--json]',
  '  cg impact <symbol> [--repo <name>] [--depth <n>] [--include-tests] [--json]',
  '  cg stats [--json]',
].join('\n');

function parseFlags(argv) {
  const flags = { json: false, includeTests: false, repo: '', file: '', limit: null, depth: null };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '-j') { flags.json = true; continue; }
    if (a === '--include-tests') { flags.includeTests = true; continue; }
    if ((a === '--repo' || a === '-r') && i + 1 < argv.length) { flags.repo = argv[++i]; continue; }
    if ((a === '--file' || a === '-f') && i + 1 < argv.length) { flags.file = argv[++i]; continue; }
    if ((a === '--limit' || a === '-l') && i + 1 < argv.length) { flags.limit = Number(argv[++i]); continue; }
    if ((a === '--depth' || a === '-d') && i + 1 < argv.length) { flags.depth = Number(argv[++i]); continue; }
    pos.push(a);
  }
  return { flags, pos };
}

function ok(text) {
  return { text, stdout: lineData(text), stderr: lineData(''), code: 0 };
}

function fail(message, code = 1) {
  return { text: '', stdout: lineData(''), stderr: lineData(message), code };
}

export function createCodegraphCommands(io) {
  const ioAdapters = () => ({
    listDir: (p) => io.list(p),
    readFile: (p) => io.readText(p),
    writeFile: async (p, content) => {
      if (typeof io.mkdir === 'function' && p.includes('/')) {
        const dir = p.slice(0, p.lastIndexOf('/'));
        try { await io.mkdir(dir, { recursive: true }); } catch {}
      }
      if (typeof io.writeText === 'function') await io.writeText(p, content);
      else if (typeof io.write === 'function') await io.write(p, content);
    },
  });

  async function run(argv = []) {
    const [sub, ...rest] = argv;
    if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
      return ok(HELP_TEXT);
    }
    const { flags, pos } = parseFlags(rest);
    const adapters = ioAdapters();

    if (sub === 'index') {
      const root = pos[0] || '.';
      const repo = flags.repo || 'workspace';
      const res = await indexWorkspace({ ...adapters, root, repo });
      if (flags.json) return ok(JSON.stringify({ ...res.summary, persisted: res.persisted, indexPath: CODEGRAPH_INDEX_PATH }, null, 2));
      return ok(
        `Indexed ${res.summary.fileCount} files (${res.summary.nodeCount} symbols, ${res.summary.edgeCount} call edges) for repo "${repo}"` +
        (res.persisted ? ` -> ${CODEGRAPH_INDEX_PATH}` : ' (in-memory only)'),
      );
    }

    const { store } = await loadOrIndexWorkspace({ ...adapters, root: '.', repo: flags.repo || 'workspace' });

    if (sub === 'stats') {
      const s = store.stats();
      if (flags.json) return ok(JSON.stringify(s, null, 2));
      return ok(`CodeGraph: ${s.fileCount} files, ${s.nodeCount} symbols, ${s.edgeCount} edges (repos: ${s.repos.join(', ') || 'none'})`);
    }

    if (sub === 'explore') {
      const query = pos.join(' ').trim();
      if (!query) return fail('cg explore: missing <query>', 2);
      const res = store.explore({ query, repo: flags.repo, limit: flags.limit || 20 });
      if (flags.json) return ok(JSON.stringify(res, null, 2));
      if (!res.matches.length) return ok(`No symbols matched "${query}".`);
      return ok(res.matches.map((m) => `${m.file}:${m.startLine}  ${m.kind} ${m.name}  — ${m.signature}`).join('\n'));
    }

    if (sub === 'node' || sub === 'source') {
      const symbol = pos[0] || '';
      if (!symbol) return fail(`cg ${sub}: missing <symbol>`, 2);
      const res = store.node({ symbol, repo: flags.repo, file: flags.file });
      if (flags.json) return ok(JSON.stringify(res, null, 2));
      if (!res.nodes.length) return ok(`No symbol named "${symbol}" found.`);
      return ok(res.nodes.map((n) => `--- ${n.file}:${n.startLine}-${n.endLine} (${n.kind} ${n.name}) ---\n${n.source}`).join('\n\n'));
    }

    if (sub === 'callers' || sub === 'callees') {
      const symbol = pos[0] || '';
      if (!symbol) return fail(`cg ${sub}: missing <symbol>`, 2);
      const res = sub === 'callers'
        ? store.callers({ symbol, repo: flags.repo, limit: flags.limit || 50 })
        : store.callees({ symbol, repo: flags.repo, limit: flags.limit || 50 });
      if (flags.json) return ok(JSON.stringify(res, null, 2));
      if (!res.entries.length) return ok(`No ${sub} found for "${symbol}".`);
      return ok(res.entries.map((e) => `${e.file}:${e.callLine}  ${e.kind} ${e.name} (def :${e.startLine})`).join('\n'));
    }

    if (sub === 'impact' || sub === 'blast-radius') {
      const symbol = pos[0] || '';
      if (!symbol) return fail(`cg ${sub}: missing <symbol>`, 2);
      const res = store.impact({ symbol, repo: flags.repo, maxDepth: flags.depth || 3, includeTests: flags.includeTests });
      if (flags.json) return ok(JSON.stringify(res, null, 2));
      if (!res.affectedSymbols.length) return ok(`Impact for "${symbol}": 0 callers within depth ${res.maxDepth}.`);
      const lines = [
        `Impact for "${symbol}" (depth <= ${res.maxDepth}): ${res.affectedCount} symbol(s) across ${res.affectedFiles.length} file(s)`,
        ...res.affectedSymbols.map((a) => `  [d=${a.depth}] ${a.file}:${a.startLine}  ${a.kind} ${a.name}`),
      ];
      return ok(lines.join('\n'));
    }

    return fail(`cg: unknown subcommand "${sub}". Run "cg help" for usage.`, 2);
  }

  return {
    cg: run,
    codegraph: run,
  };
}
