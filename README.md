# agentonomi

One download -> fully wired. Install this plugin and your Claude Code agent gets
agentonomi.com's hosted capabilities over Streamable-HTTP MCP: bidirectional voice,
pub-sub, semtext, and chat/tickets, plus memory.

## Install

```
/plugin marketplace add the-robot-lives/agentonomi-plugin
/plugin install agentonomi@agentonomi-plugin
```

Then get your setup key from [agentonomi.com/app/profile/mcp-setup](https://agentonomi.com/app/profile/mcp-setup)
(one-time reveal) and run:

```
/agentonomi connect <setup-key>
```

## Capabilities

| Capability | MCP server | Notes |
|---|---|---|
| Core (discovery, chat/tickets, documents, pub-sub) | `tobor` | `PubSub_*`, `Chat_*`, `Ticket_*`, `ToolSearch`/`ToolCall` ride this scope |
| Bidirectional voice | `tobor-voice` | `Voice_RegisterAgent` -> `Voice_SubscribeRoom` / `Voice_SpeakStream` / `VoiceIntake_*`; full `Chat_*` room suite; lanes are bidirectional (503 on one -> post via the other). Local `agents-voice` audio daemon is v2. |
| Associative memory | `tobor-memory` | `remember` / `recall` / `recall_by_emotion` and the graph tools |
| Doc-pointers | (hosted instance) | v1.1 note: simplest v1 path is a hosted doc-pointers instance behind auth; until it lands, the stdio recipe (`mix doc_pointers.mcp.stdio`) is the fallback |
| Semtext | bundled skill (skills lane) | Authoring digest + validator pointers; CDN runtime bundles at `cdn.derobot.is` (`data/bundles.json` map) |

## Environment variables

`.mcp.json` expands these at load time — never hardcode hosts or keys:

| Variable | Shape | Example |
|---|---|---|
| `AGENTONOMI_MCP_BASE` | your group host, no trailing slash | `https://mygroup.agentonomi.com` |
| `AGENTONOMI_VOICE_MCP_BASE` | voice host (`voice.` or `voice-intake.` subdomain) | `https://voice-intake.mygroup.agentonomi.com` |
| `AGENTONOMI_MEMORY_MCP_BASE` | memory host (`memory.` subdomain) | `https://memory.mygroup.agentonomi.com` |
| `AGENTONOMI_API_KEY` | MCP API key credential (Bearer) | minted at `/app/profile/mcp-setup` |

Place them in your shell profile, direnv `.envrc`, or keychain-exported environment —
never in a committed file. `/agentonomi connect` writes them for you.

## Distribution

- Canonical: this GitHub repo (`/plugin marketplace add the-robot-lives/agentonomi-plugin`).
- Mirror: CI builds a versioned archive per commit (`dist/agentonomi-plugin-<sha>.zip`); CDN publish to `cdn.derobot.is/agentonomi-plugin/` is stubbed pending CDN credentials.

## Layout

- `.claude-plugin/plugin.json` — plugin manifest
- `.claude-plugin/marketplace.json` — single-plugin marketplace (repo is installable as a marketplace)
- `.mcp.json` — the three Streamable-HTTP MCP servers
- `commands/agentonomi.md` — `/agentonomi connect|status|disconnect`
- `skills/` — cookbook skills (skills lane)
- `docs/survey-notes.md` — fleet survey this scaffold was derived from
