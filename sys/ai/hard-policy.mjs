// Orthogonal hard policies (codegraff pattern #2).
//
// Hard policies enforce workspace, provider, tool, MCP and network restrictions
// independently of interactive approval modes (`default`, `acceptEdits`, `bypass`).
// Even permissive/bypass approval mode cannot weaken or lift a hard policy denial.
//
// Like action-policy.mjs, this lives in host/app state, never in workspace files.

function cleanList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((x) => String(x || '').trim()).filter(Boolean))];
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
}

function pathMatchesPrefix(path, prefix) {
  const p = normPath(path);
  const pre = normPath(prefix);
  if (!pre) return false;
  return p === pre || p.startsWith(pre + '/');
}

function hostMatches(host, pattern) {
  const h = String(host || '').trim().toLowerCase();
  const pat = String(pattern || '').trim().toLowerCase();
  if (!h || !pat) return false;
  if (pat === '*') return true;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // ".example.com"
    return h === pat.slice(2) || h.endsWith(suffix);
  }
  return h === pat;
}

export function normaliseHardPolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ws = src.workspaces && typeof src.workspaces === 'object' ? src.workspaces : {};
  const prov = src.providers && typeof src.providers === 'object' ? src.providers : {};
  const tools = src.tools && typeof src.tools === 'object' ? src.tools : {};
  const mcp = src.mcp && typeof src.mcp === 'object' ? src.mcp : {};
  const net = src.network && typeof src.network === 'object' ? src.network : {};

  return Object.freeze({
    workspaces: Object.freeze({
      allowPrefixes: Object.freeze(cleanList(ws.allowPrefixes).map(normPath)),
      denyPrefixes: Object.freeze(cleanList(ws.denyPrefixes).map(normPath)),
    }),
    providers: Object.freeze({
      allow: Object.freeze(cleanList(prov.allow).map((s) => s.toLowerCase())),
      deny: Object.freeze(cleanList(prov.deny).map((s) => s.toLowerCase())),
    }),
    tools: Object.freeze({
      deny: Object.freeze(cleanList(tools.deny).map((s) => s.toLowerCase())),
    }),
    mcp: Object.freeze({
      allow: Object.freeze(cleanList(mcp.allow).map((s) => s.toLowerCase())),
      deny: Object.freeze(cleanList(mcp.deny).map((s) => s.toLowerCase())),
    }),
    network: Object.freeze({
      offlineOnly: Boolean(net.offlineOnly),
      allowHosts: Object.freeze(cleanList(net.allowHosts).map((s) => s.toLowerCase())),
      denyHosts: Object.freeze(cleanList(net.denyHosts).map((s) => s.toLowerCase())),
    }),
  });
}

function extractHost(hostOrUrl) {
  const s = String(hostOrUrl || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try { return new URL(s).hostname.toLowerCase(); } catch { return ''; }
  }
  return s.split('/')[0].split(':')[0].toLowerCase();
}

/**
 * Evaluate a planned action against orthogonal hard policies.
 * Interactive approval `mode` is intentionally ignored here so bypass/acceptEdits
 * can never override a hard policy.
 */
export function evaluateHardPolicy(rawPolicy, context = {}) {
  const policy = normaliseHardPolicy(rawPolicy);
  const tool = String(context.tool || '').trim().toLowerCase();
  const provider = String(context.provider || '').trim().toLowerCase();
  const mcpServer = String(context.mcpServer || '').trim().toLowerCase();
  const targetPath = context.path ?? context.args?.path ?? context.args?.file ?? '';
  const rawHost = context.host ?? context.url ?? context.args?.url ?? '';
  const host = extractHost(rawHost);

  if (tool && policy.tools.deny.includes(tool)) {
    return {
      allowed: false,
      domain: 'tool',
      violated: tool,
      reason: `Hard policy denies tool "${tool}" regardless of approval mode.`,
    };
  }

  if (provider) {
    if (policy.providers.deny.includes(provider)) {
      return {
        allowed: false,
        domain: 'provider',
        violated: provider,
        reason: `Hard policy denies provider "${provider}".`,
      };
    }
    if (policy.providers.allow.length > 0 && !policy.providers.allow.includes(provider)) {
      return {
        allowed: false,
        domain: 'provider',
        violated: provider,
        reason: `Hard policy restricts providers to [${policy.providers.allow.join(', ')}]; "${provider}" is not allowed.`,
      };
    }
  }

  if (mcpServer) {
    if (policy.mcp.deny.includes(mcpServer)) {
      return {
        allowed: false,
        domain: 'mcp',
        violated: mcpServer,
        reason: `Hard policy denies MCP server "${mcpServer}".`,
      };
    }
    if (policy.mcp.allow.length > 0 && !policy.mcp.allow.includes(mcpServer)) {
      return {
        allowed: false,
        domain: 'mcp',
        violated: mcpServer,
        reason: `Hard policy restricts MCP servers to [${policy.mcp.allow.join(', ')}]; "${mcpServer}" is not allowed.`,
      };
    }
  }

  if (targetPath) {
    for (const pre of policy.workspaces.denyPrefixes) {
      if (pathMatchesPrefix(targetPath, pre)) {
        return {
          allowed: false,
          domain: 'workspace',
          violated: pre,
          reason: `Hard policy denies workspace path "${normPath(targetPath)}" (matches denied prefix "${pre}").`,
        };
      }
    }
    if (policy.workspaces.allowPrefixes.length > 0) {
      const ok = policy.workspaces.allowPrefixes.some((pre) => pathMatchesPrefix(targetPath, pre));
      if (!ok) {
        return {
          allowed: false,
          domain: 'workspace',
          violated: normPath(targetPath),
          reason: `Hard policy restricts workspace paths to [${policy.workspaces.allowPrefixes.join(', ')}].`,
        };
      }
    }
  }

  if (host) {
    if (policy.network.offlineOnly) {
      return {
        allowed: false,
        domain: 'network',
        violated: host,
        reason: `Hard policy enforces offlineOnly; network access to "${host}" is denied.`,
      };
    }
    for (const pat of policy.network.denyHosts) {
      if (hostMatches(host, pat)) {
        return {
          allowed: false,
          domain: 'network',
          violated: host,
          reason: `Hard policy denies network host "${host}" (matches "${pat}").`,
        };
      }
    }
    if (policy.network.allowHosts.length > 0) {
      const ok = policy.network.allowHosts.some((pat) => hostMatches(host, pat));
      if (!ok) {
        return {
          allowed: false,
          domain: 'network',
          violated: host,
          reason: `Hard policy restricts network hosts to [${policy.network.allowHosts.join(', ')}]; "${host}" is not allowed.`,
        };
      }
    }
  }

  return { allowed: true, domain: null, violated: null, reason: '' };
}
