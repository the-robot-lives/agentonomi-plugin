# Changelog

## 2026-12-16

- v0.3.0 (#1 → develop, → main (#2)): unified multi-harness plugin supporting **Claude Code**, **Antigravity (`agy`)**, **Grok Build CLI (`grok`)**, and **Codex CLI** (`adapters/codex/`).
- v0.3.0 (#1): merged `tobor-hub` v2.1 Unix-socket event transport into `hooks/logic.ts` & `hooks/register.ts` (`transport`, `hubSocketPath`, `delivery`, `wakeKinds` userConfig): external-origin verification (`tobor-provider` | `external-provider` only; rejects `local-peer`), `v === 2` enforcement, data-provenance blockquoting in `lite`/`inline` (`lite` never serializes raw `payload`), `HUB_POLL_MAX_CHARS` guard on `/poll` and tool calls, backoff & circuit-breaker accounting on malformed/oversized `/poll` responses, bounded retry before cursor advance on delivery failure, 3-failure auto-fallback to legacy `Notifications_Poll`, priority/VIP wake routing (`critical`/`vip`/`high` via `$.prompt.submit`; `normal`/`low` passively via `$.session.append`), AGENTK-411 spool support (`TOBOR_INBOX_DIR`), and all 7 focus-aware model tools (`pubsub_watch`, `pubsub_ack`, `pubsub_pending`, `pubsub_away`, `pubsub_mute`, `pubsub_vip`, `pubsub_focus` — no `pubsub_publish`).
- v0.3.0 (#1): added native Antigravity manifests at root (`plugin.json`, `mcp_config.json`, `hooks.json`), dedicated Grok Build CLI bundle (`grok/` + `.grok-plugin/marketplace.json`), and Codex CLI adapter snippets (`adapters/codex/`).
- v0.3.0 (#1): added drop-in starter `CLAUDE.md`/`AGENTS.md` template (`templates/AGENTONOMI-STARTER.md`), optional **The Trinity Protocol** & **The Accords** digests (`templates/protocols/`), and `/agentonomi starter [--with-accords]` command workflow.

## 2026-12-09

- v0.2.1: MIT license (`LICENSE`, `license` in plugin.json and the marketplace entry); repository published publicly with a single clean commit; test fixtures use synthetic ids; skill text names the agentonomi tool catalog.
- v0.2.0: OAuth-first connection to the per-org endpoint `https://agentonomi.com/<org>/endpoint/<endpoint>/mcp`; setup key as fallback via `AGENTONOMI_API_KEY` (alias `TOBOR_LOCKER_AUTH_TOKEN`) through a `headersHelper`; settings move to `userConfig` (org, endpoint, recipient, rooms, mentions, inject_kinds, poll_seconds, mcp_server, remote_config_url).
- v0.2.0: inbox poller hook (`Notifications_Poll` through Claude Code's own MCP connection; toasts, quoted-data injection, throttle, backoff, circuit breaker) and room watcher hook (`Chat_ListMessages`; toasts, @mention injection); `/agentonomi-inbox status|pause|resume|watch|unwatch|rooms`. Ported from an earlier pubsub mod with no house defaults; remote config limited to agentonomi.com; the stale `mergeRemoteConfig` test now asserts narrow-only.
- v0.2.0: `agentonomi-services` skill (tool discovery, chat, tickets, pub-sub, sessions, memory, inbox); existing skills re-pointed at the single `agentonomi` server; `/agentonomi connect|key|status|disconnect` rewritten for OAuth.
- v0.2.0: optional `scripts/agentonomi-room-watch.mjs` realtime WebSocket room tail (key lane, no keychain access).
- v0.2.0: icon, PRIVACY.md, zip release on tag (CI), `claude plugin validate --strict` and `claude plugin test` as CI gates. Removed the separate voice/memory/doc-pointers servers and the survey notes.

## 2026-11-30

- v0.1.0: scaffold: four MCP servers over env vars, `/agentonomi connect|status|disconnect`, pubsub/tickets/voice/semtext skills.
