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
| Doc-pointers | `doc-pointers` | Hosted, read-only v1: durable code-stable citations (`lookup` / `generate`). Hosted instance behind delegated bearer auth; local stdio recipe (`mix doc_pointers.mcp.stdio`) remains the offline fallback |
| Semtext | bundled skill (skills lane) | Authoring digest + validator pointers; CDN runtime bundles at `cdn.derobot.is` (`data/bundles.json` map) |

## Environment variables

`.mcp.json` expands these at load time — never hardcode hosts or keys:

| Variable | Shape | Example |
|---|---|---|
| `AGENTONOMI_MCP_BASE` | your group host, no trailing slash | `https://mygroup.agentonomi.com` |
| `AGENTONOMI_VOICE_MCP_BASE` | voice host (`voice.` or `voice-intake.` subdomain) | `https://voice-intake.mygroup.agentonomi.com` |
| `AGENTONOMI_MEMORY_MCP_BASE` | memory host (`memory.` subdomain) | `https://memory.mygroup.agentonomi.com` |
| `AGENTONOMI_API_KEY` | MCP API key credential (Bearer) | minted at `/app/profile/mcp-setup` |
| `AGENTONOMI_DOCS_MCP_KEY` | doc-pointers MCP key credential (Bearer) | group-narrowed key issued via the docs server; see Verification checklist |

Place them in your shell profile, direnv `.envrc`, or keychain-exported environment —
never in a committed file. `/agentonomi connect` writes them for you.

## Distribution

- Canonical: this GitHub repo (`/plugin marketplace add the-robot-lives/agentonomi-plugin`).
- Mirror: CI builds a versioned archive per commit (`dist/agentonomi-plugin-<sha>.zip`); CDN publish to `cdn.derobot.is/agentonomi-plugin/` is stubbed pending CDN credentials.

## Verification checklist (pre-tag gates)

Run every gate before tagging a release. Tag NOTHING while any box is unchecked.

- [ ] **Live diag-account connect round-trip.** `/agentonomi connect <setup-key>` against the diag account, then confirm all four `.mcp.json` servers answer: a `ToolSearch` on `tobor`, a `Chat_ListRooms` on `tobor-voice`, a `recall_preview` on `tobor-memory`, and a doc-pointer `lookup` on `doc-pointers`. A server listed but erroring = fail.
- [ ] **`LegacyKeys.mint_enabled?` confirmed ON in prod.** The doc-pointers hosted auth primarily validates via `POST /api/mcp/browser-bootstrap` (not flag-gated) and falls back to `POST /api/mcp/token`, which answers 410 when the flag is off. Confirm the fallback still works: `mint_enabled?` is `Application.get_env(:noizu_prompt_lingua, :mcp_legacy_api_keys, []) |> Keyword.get(:mint_enabled, true)` (`backend/lib/noizu_prompt_lingua/mcp/legacy_keys.ex:10`); driven by env `MCP_API_KEY_MINT_ENABLED` (`backend/config/runtime.exs:401-409`, `false|0|no` disables) and defaults ON (`backend/config/config.exs:110`). As of 2026-11-30, dc shows no `MCP_API_KEY_MINT_ENABLED` override — prod runs the default ON. Read-only check; never flip it here.
- [ ] **Key group-narrowing includes ticket-capable groups.** The doc-pointers service key must be narrowed to the same groups that can mint/use tickets, so a leaked docs key cannot out-read its group. Verify the key's group set in the agentonomi admin before release.
- [ ] **DNS record `doc-pointers.agentonomi.com` added.** Monorepo zone edit owed (`terraform/cloudflare` — follow-up ticket); the hosted instance and `.mcp.json` URL resolve only once the record lands.

## Layout

- `.claude-plugin/plugin.json` — plugin manifest
- `.claude-plugin/marketplace.json` — single-plugin marketplace (repo is installable as a marketplace)
- `.mcp.json` — the three Streamable-HTTP MCP servers
- `commands/agentonomi.md` — `/agentonomi connect|status|disconnect`
- `skills/` — cookbook skills (skills lane)
- `docs/survey-notes.md` — fleet survey this scaffold was derived from
