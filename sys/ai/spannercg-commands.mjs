// NakliOS common-rail commands & Anvil tool definitions for Spanner Omni + SpannerCG.
//
// Registers 4 read-only commands via `naklios.experimental_commands.register(...)`:
//   - codegraph.explore
//   - codegraph.source
//   - codegraph.call_paths
//   - codegraph.blast_radius
//
// All schemas follow sys/host/catalog.mjs's `validateInput` subset.

import { createSpannerCGClient } from './spannercg-client.mjs';

export const SPANNERCG_COMMANDS = Object.freeze([
  {
    name: 'codegraph.explore',
    description: 'Search indexed repositories and symbols in the local Spanner Omni code graph.',
    scope: 'read',
    destructive: false,
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1 },
        repo: { type: 'string' },
        language: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'codegraph.source',
    description: 'Fetch exact source code for a symbol from the local Spanner Omni code graph.',
    scope: 'read',
    destructive: false,
    input: {
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1 },
        repo: { type: 'string' },
        file: { type: 'string' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'codegraph.call_paths',
    description: 'Trace cross-repo callers, callees, or call paths for a symbol in Spanner Omni.',
    scope: 'read',
    destructive: false,
    input: {
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1 },
        target: { type: 'string' },
        direction: { type: 'string', enum: ['callers', 'callees', 'both'] },
        maxDepth: { type: 'integer' },
        repo: { type: 'string' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'codegraph.blast_radius',
    description: 'Compute cross-repo symbol blast radius (affected callers and files) in 1 call.',
    scope: 'read',
    destructive: false,
    input: {
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1 },
        repo: { type: 'string' },
        maxDepth: { type: 'integer' },
        includeTests: { type: 'boolean' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
]);

/**
 * Register SpannerCG commands on the NakliOS common rail via
 * `naklios.experimental_commands.register(list)`, where each command entry
 * carries its own `handler(input)` matching the NakliOS host SDK contract.
 */
export function registerSpannerCGCommands(naklios, client = createSpannerCGClient()) {
  if (!naklios?.experimental_commands || typeof naklios.experimental_commands.register !== 'function') {
    throw new Error('naklios.experimental_commands.register is required to register SpannerCG commands.');
  }

  const dispatch = async (name, input = {}) => {
    switch (name) {
      case 'codegraph.explore':
        return client.explore(input);
      case 'codegraph.source':
        return client.source(input);
      case 'codegraph.call_paths':
        return client.callPaths(input);
      case 'codegraph.blast_radius':
        return client.blastRadius(input);
      default:
        return { ok: false, code: 'UNKNOWN_COMMAND', error: `Unknown SpannerCG command "${name}".` };
    }
  };

  const list = SPANNERCG_COMMANDS.map((cmd) => ({
    ...cmd,
    handler: (input = {}) => dispatch(cmd.name, input),
  }));

  return naklios.experimental_commands.register(list);
}

/** OpenAI-style tool definitions for Anvil agents. */
export function spannerCGTools() {
  return SPANNERCG_COMMANDS.map((cmd) => ({
    type: 'function',
    function: {
      name: cmd.name.replace(/\./g, '_'),
      description: cmd.description,
      parameters: cmd.input,
    },
  }));
}

/** Direct tool executor for Anvil's tool loop. */
export function createSpannerCGToolExecutor(client = createSpannerCGClient()) {
  const map = {
    codegraph_explore: (args) => client.explore(args),
    codegraph_source: (args) => client.source(args),
    codegraph_call_paths: (args) => client.callPaths(args),
    codegraph_blast_radius: (args) => client.blastRadius(args),
  };
  return async (toolName, args = {}) => {
    const fn = map[String(toolName || '')];
    if (!fn) return null;
    const res = await fn(args);
    return JSON.stringify(res, null, 2);
  };
}
