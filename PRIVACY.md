# Privacy: agentonomi plugin for Claude Code

This page describes what the plugin itself sends and stores. Your use of
agentonomi.com is governed by agentonomi.com's own terms and policies.

## What the plugin sends, and where

- **Only to agentonomi.com.** The MCP server URL is
  `https://agentonomi.com/<org>/endpoint/<endpoint>/mcp`. The optional room
  watcher script connects to `wss://agentonomi.com/socket/websocket` and, in
  the key lane, `https://agentonomi.com/api/mcp/browser-bootstrap`. The
  optional remote config URL is refused unless its host is `agentonomi.com`.
- **Tool calls you or the model make**, with their arguments, as any MCP
  client does.
- **Background polls** by the inbox poller and room watcher: your org slug,
  your configured recipient handle, watched room ids, and read cursors. The
  polls are read-only: they never post, acknowledge or mark anything read.

The plugin sends nothing to any other party and includes no analytics or
telemetry of its own.

## What the plugin stores on your machine

- **Settings** you enter in `/plugin configure agentonomi`, in Claude Code's
  settings.
- **Read cursors and your runtime room list**, in Claude Code's per-plugin
  store, so a restart does not replay old messages.
- **No credentials.** OAuth tokens are held by Claude Code. A setup key, if
  you use one, stays in your own environment (`AGENTONOMI_API_KEY`) and is
  only written to Claude Code as a request header.

## Removing it

`/mcp` → `agentonomi` → Clear authentication; unset `AGENTONOMI_API_KEY` and
revoke the key at https://agentonomi.com/app/profile/mcp-setup;
`/plugin uninstall agentonomi`.
