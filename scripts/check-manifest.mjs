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
const s = servers.agentonomi;
if (!s) fail('.mcp.json missing server "agentonomi"');
if (!String(s.url || '').startsWith('https://agentonomi.com/${user_config.org}/endpoint/')) {
  fail('server "agentonomi" url must be the per-org endpoint built from ${user_config.org}');
}
if (s.headers && Object.keys(s.headers).length > 0) fail('server "agentonomi" must not carry static headers (OAuth first; key via headersHelper)');
if (!String(s.headersHelper || '').includes('scripts/auth-header.sh')) fail('server "agentonomi" headersHelper must be scripts/auth-header.sh');
for (const [name, srv] of Object.entries(servers)) {
  for (const [k, v] of Object.entries(srv.headers || {})) {
    if (/\b(sk|key|token|secret)-?[A-Za-z0-9]{12,}/.test(String(v))) fail(`server "${name}" header "${k}" looks like a literal secret`);
  }
}
for (const [k, v] of Object.entries(plugin.userConfig || {})) {
  const d = String(v.default ?? '');
  if (/the-robot-lives|noizu|tobor\.locker|\bloom\b/i.test(d)) fail(`userConfig.${k} default carries an internal name`);
}

console.log('OK: manifests structurally valid; .mcp.json uses userConfig placeholders and no static credentials.');
