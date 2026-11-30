#!/usr/bin/env node
// Structural manifest check — CI fallback when the claude CLI is unavailable.
// Validates what `claude plugin validate --strict` covers for this scaffold:
// manifest fields, marketplace/manifest name equality, and .mcp.json server entries.

import { readFileSync } from 'node:fs';

const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exit(1); };
const readJson = (p) => {
  try { return JSON.parse(readFileSync(p, 'utf8')); }
  catch (e) { fail(`${p} is not valid JSON: ${e.message}`); }
};

const plugin = readJson('.claude-plugin/plugin.json');
const market = readJson('.claude-plugin/marketplace.json');
const mcp = readJson('.mcp.json');

if (!/^[a-z][a-z0-9-]*$/.test(plugin.name) || /^(claude|anthropic|anthropics|cc-plugin)-/.test(plugin.name)) {
  fail(`plugin.name "${plugin.name}" must be kebab-case and not claude-/anthropic-/cc-plugin- prefixed`);
}
if (typeof plugin.description !== 'string' || plugin.description.length < 10) fail('plugin.description missing/short');

const entry = (market.plugins || []).find((p) => p.name === plugin.name);
if (!entry) fail(`marketplace.json has no entry named "${plugin.name}" (entry name must equal manifest name)`);
if (entry.source !== './' && !(entry.source && entry.source.source)) fail('marketplace entry source missing');
if (market.version && plugin.version) fail('version set in both plugin.json and marketplace entry');

const servers = mcp.mcpServers || mcp;
const required = ['tobor', 'tobor-voice', 'tobor-memory'];
for (const name of required) {
  const s = servers[name];
  if (!s) fail(`.mcp.json missing server "${name}"`);
  if (!s.url) fail(`server "${name}" missing url`);
  if (!s.url.startsWith('${AGENTONOMI_')) fail(`server "${name}" url must start with an AGENTONOMI env placeholder (no hardcoded hosts)`);
  const auth = (s.headers || {}).Authorization || '';
  if (!auth.includes('${AGENTONOMI_API_KEY}')) fail(`server "${name}" Authorization must reference \${AGENTONOMI_API_KEY}`);
  for (const [k, v] of Object.entries(s.headers || {})) {
    if (/\b(sk|key|token|secret)-?[A-Za-z0-9]{12,}/.test(String(v))) fail(`server "${name}" header "${k}" looks like a literal secret`);
  }
}

console.log('OK: manifests structurally valid; .mcp.json uses env placeholders only.');
