#!/usr/bin/env node
// Structural manifest check — CI fallback and multi-harness consistency gate.
// Validates Claude Code (.claude-plugin/*, .mcp.json), Antigravity root
// (plugin.json, mcp_config.json, hooks.json), Grok Build CLI (.grok-plugin/*,
// grok/*), Codex snippets (adapters/codex/*), and starter templates.

import { existsSync, readFileSync } from 'node:fs';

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
for (const reqKey of ['transport', 'hubSocketPath', 'delivery', 'wakeKinds']) {
  if (!(reqKey in (plugin.userConfig || {}))) fail(`.claude-plugin/plugin.json missing userConfig.${reqKey}`);
}

// Antigravity (agy) root manifests
const agyPlugin = readJson('plugin.json');
const agyMcp = readJson('mcp_config.json');
const agyHooks = readJson('hooks.json');
if (agyPlugin.name !== plugin.name) fail(`plugin.json name "${agyPlugin.name}" must match "${plugin.name}"`);
if (agyPlugin.version !== plugin.version) fail(`plugin.json version "${agyPlugin.version}" must match "${plugin.version}"`);
const agyToborHub = agyMcp.mcpServers?.['tobor-hub'];
const agyAgentonomi = agyMcp.mcpServers?.agentonomi;
if (!agyToborHub || !agyAgentonomi) {
  fail('mcp_config.json must register both "tobor-hub" and "agentonomi"');
}
if (typeof agyToborHub.command !== 'string' || agyToborHub.command.trim() === '') {
  fail('mcp_config.json "tobor-hub" must define a non-empty command');
}
if (typeof agyAgentonomi.serverUrl !== 'string' || agyAgentonomi.serverUrl.trim() === '') {
  fail('mcp_config.json "agentonomi" must define a non-empty serverUrl');
}
if (!agyHooks['tobor-hub-events']?.SessionStart || !agyHooks['tobor-hub-events']?.PreInvocation || !agyHooks['tobor-hub-events']?.Stop) {
  fail('hooks.json must define "tobor-hub-events" with SessionStart, PreInvocation, and Stop');
}

// Grok Build CLI bundle + marketplace
const grokMarket = readJson('.grok-plugin/marketplace.json');
const grokPlugin = readJson('grok/.claude-plugin/plugin.json');
const grokMcp = readJson('grok/.mcp.json');
const grokHooks = readJson('grok/hooks/hooks.json');
const grokMarketEntry = Array.isArray(grokMarket.plugins)
  ? grokMarket.plugins.find((p) => p.name === plugin.name)
  : undefined;
if (!grokMarketEntry) {
  fail('.grok-plugin/marketplace.json missing agentonomi entry');
}
if (grokMarketEntry.version !== plugin.version) {
  fail(`.grok-plugin/marketplace.json entry version "${grokMarketEntry.version}" must match root plugin.json version "${plugin.version}"`);
}
if (grokMarket.version !== undefined && grokMarket.version !== plugin.version) {
  fail(`.grok-plugin/marketplace.json version "${grokMarket.version}" must match root plugin.json version "${plugin.version}"`);
}
if (grokPlugin.name !== plugin.name || grokPlugin.version !== plugin.version) {
  fail('grok/.claude-plugin/plugin.json name/version must match root plugin.json');
}
if (!grokMcp.mcpServers?.tobor_hub || !grokMcp.mcpServers?.agentonomi) {
  fail('grok/.mcp.json must register underscore-safe "tobor_hub" and "agentonomi"');
}
if (!grokHooks.hooks?.SessionStart || !grokHooks.hooks?.PostToolUse || !grokHooks.hooks?.Stop) {
  fail('grok/hooks/hooks.json must define SessionStart, PostToolUse, and Stop');
}

// Codex adapter & starter templates
for (const reqFile of [
  'adapters/codex/config.toml.example',
  'adapters/codex/hooks.json',
  'adapters/codex/README.md',
  'templates/AGENTONOMI-STARTER.md',
  'templates/protocols/the-trinity-protocol.summary.md',
  'templates/protocols/the-accords.summary.md',
]) {
  if (!existsSync(reqFile)) fail(`missing required file: ${reqFile}`);
}
readJson('adapters/codex/hooks.json');

console.log('OK: all multi-harness manifests (Claude Code, Antigravity, Grok, Codex) and templates are structurally valid.');
