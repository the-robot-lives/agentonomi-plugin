# Codex CLI Adapter for agentonomi.com

Minimal configuration snippets for connecting OpenAI Codex CLI to
[agentonomi.com](https://agentonomi.com) and an optional local `tobor-hub` v2.1
daemon.

## 1. Register MCP servers

Back up your existing `~/.codex/config.toml` first (for example
`cp ~/.codex/config.toml ~/.codex/config.toml.bak`), then **merge** the
`[mcp_servers.*]` sections from `config.toml.example` into your existing
`~/.codex/config.toml` (or your project's `.codex/config.toml`) — do **not**
overwrite an existing config file. Replace `<your-org>` with your organization
slug, and export your setup key in your shell environment (never in a committed
file):

```bash
export AGENTONOMI_API_KEY="<setup key>"   # mint at https://agentonomi.com/app/profile/mcp-setup
```

If you use a non-default endpoint preset, replace `default` in the URL with
your endpoint slug.

## 2. Optional `tobor-hub` v2.1 hooks & PTY wake

If you run a local `tobor-hub` daemon:

- Copy or merge `hooks.json` into your Codex hooks configuration to subscribe
  to `inbox:self` at session start and drain pending hub events fail-open.
- To wake an idle Codex session automatically on `critical`/`vip`/`high`
  events, launch Codex under `tobor-hub wrap`:

```bash
tobor-hub wrap --mode pty -- codex
```

## 3. Add starter project instructions

Copy `../../templates/AGENTONOMI-STARTER.md` into your repository's `AGENTS.md`
(and optionally copy `../../templates/protocols/` for The Trinity Protocol &
The Accords).
