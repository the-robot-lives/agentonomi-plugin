# Fleet survey — onboarding Claude Code plugin for agentonomi.com users (read-only, 2026-11-30)

Note: written to this plan file instead of `.tmp/plugin-onboarding-survey.md` (plan mode allows only this file).

## WEDGE

**Who provisions the agentonomi account + API key that the plugin is supposed to wire up?** Every capability (voice, pubsub, memory, documents) sits behind the dual-auth wall (OAuth 2.1 AS — marked "live-oauth (partial)" — or MCP API key → short-lived JWT bootstrap), and this sweep found no self-serve signup/entitlement surface for external users: keys are minted by already-authenticated session users at `/app/mcp-setup` (narrowed_groups, no pricing/rate/quota model found). If v1 users are actually the fleet's own machines and personas (keys already exist in dc/Infisical), the plugin is mostly a config-bundler and its "onboarding" value is thin; if truly external, the missing piece is not the plugin — it's self-serve key minting on agentonomi.com, and the plugin should be built around `GET /api/v1/auth/mcp/config` + the OAuth connector path, not static URLs.

## Assumption table

| # | Assumption | Evidence | Status |
|---|---|---|---|
| A1 | Plugin = Claude Code plugin (plugin.json + .mcp.json + skills/commands/hooks) from a git repo / marketplace.json | Official marketplace schema in `~/.claude/plugins/marketplaces/claude-plugins-official/.claude-plugin/marketplace.json`; in-house `claude-plugin-engineer` skill documents plugin.json/marketplace.json/hooks.json/mods; house mods exist (`agent-kit-mcp/mods/pubsub`) | Supported — proceed |
| A2 | External users can obtain agentonomi credentials | No signup flow found; setup-key flow requires an authenticated session user | UNVERIFIED — biggest open risk |
| A3 | `tobor.locker` / `agentonomi.com` MCP endpoints are live and publicly reachable | MCP-SERVICES.md rows marked "live-oauth (partial)"; DNS/TLS not probed in this sweep | Partially verified |

## 1. Plugin conventions in this fleet

- **No house plugin installed.** `~/.claude/plugins/installed_plugins.json` holds only official-marketplace plugins (swift-lsp, rust-analyzer-lsp). One marketplace registered: `claude-plugins-official` (anthropics/claude-plugins-official). marketplace.json schema example at `~/.claude/plugins/marketplaces/claude-plugins-official/.claude-plugin/marketplace.json` — fields: `$schema`, `name`, `description`, `owner{name,email}`, `renames{}`, `plugins[]{name, description, author, category, source{source:"git-subdir", url, path, ref, sha}, homepage}`.
- **The fleet's plugin authority is a skill, not a plugin:** `Projects/skills` repo (`github.com/the-robot-lives/skills`), skill at `skills/ai-agent-platforms/claude-plugin-engineer/` (symlinked into `~/.claude/skills/`). Full reference for plugin.json, `.mcp.json` (bundled MCP incl. local stdio stubs), hooks.json, mods (`$.tool.register`, `register(on)`), `${CLAUDE_PLUGIN_ROOT}` path discipline, `claude plugin validate --strict` / `plugin test` / `plugin eval` gates. Repo layout: `catalog.yaml`, `categories.yaml`, `tags.yaml`, `skills/`, `mods/`, `shared/`, `scripts/`, `docs/`; promoted to `~/.claude/skills` (skills-promotion subtree conventions in memory).
- **Easel** (`mcp__easel__chart`, "cc-plugin-easel … $.tool.register") is a cowork-synced plugin: `~/.claude/plugins/synced/<uuid>/cowork-plugin-management` + `manifest.json` + `.marketplaces.json`. Source repo not found under Work/Space — treat as external; not an in-fleet template to copy.
- **House plugin-like artifact that already exists:** `Projects/agent-kit-mcp/mods/pubsub` + `claude-mods/pubsub` — a Claude Code mod shipping with agent-kit; `~/.claude/plugins/store/pubsub_inline-*.json` shows the host-side per-user cursor state it writes (`pubsub:cursor:<org>:<vessel>`).
- Well-formed plugin here = classic plugin: `plugin.json` + `.mcp.json` (HTTP MCP entries for tobor scopes; local stdio stub for doc-pointers) + `skills/` (sem-text-author, pub-sub-test, lit-dev digests) + `commands/` + optional hooks; validated with `claude plugin validate --strict`; distributed from a git repo via marketplace.json `git-subdir` source.

## 2. agent-kit MCP access for EXTERNAL users

- **Repo:** `Projects/agent-kit-mcp` (canonical twin `Portfolio/Apps/AI/NoizuPromptLingo`; deployed product = agentonomi.com, per `docs/MCP-SERVICES.md` line 108-109 and memory "agentonomi.com = agent-kit-mcp main").
- **Endpoints (router: `backend/lib/noizu_prompt_lingua_web/router.ex`):** Streamable HTTP plug `Noizu.MCP.Transport.StreamableHTTP.Plug`, routed by subdomain: `<group>.tobor.locker/mcp` and `<group>.agentonomi.com/mcp`, plus path-scoped `/custom/<slug>/mcp` (RFC 9728 protected-resource metadata at path variants). Enumerated scopes: root (discovery ToolSummary/Search/Definition/Call/Help + NPLLoad/NPLSpec + keys + org/project/session CRUD), `sessions.`, `organizations.`, `projects.`, `tickets.`, artifacts, assets, chat, documents, github, instructions, notes, personas, review, wiki, `memory.`, `voice.`, `voice-intake.`; on agentonomi.com: `/evals/mcp`, `/documents/mcp`.
- **Auth (dual):** (a) OAuth 2.1 AS embedded in Phoenix (`tobor.locker`, NOT Authentik) for MCP connectors (Claude.ai, ChatGPT, CLI), JWKS + AS metadata + protected-resource discovery; (b) MCP API keys — user-scoped, stored Bcrypt-hashed with 8-char lookup prefix / 4-char `key_hint`, `narrowed_groups` (toolset narrowing via `toolset_config`); bootstrap endpoint under `scope "/api/mcp", :mcp_key_required` **mints a short-lived MCP JWT from an active MCP API key** — that Bearer JWT is what the /mcp endpoints require.
- **Setup UX:** Next.js page `frontend/src/app/app/mcp-setup/page.tsx` + Hologram twin `MeMcpSetupPage` (`/app/profile/mcp-setup`, `backend/.../hologram/pages/me_mcp_setup_page.ex`, store `hologram/mcp_setup_store.ex`): one-step `create_setup_key` (`AuthController#create_mcp_setup_key`, gated by `MCP.LegacyKeys.mint_enabled?`), `mint_token` from a PASTED raw key, one-time reveals (raw key/token exist in page state only, never persisted), revoke/clear-narrowing via `AuthController.list_mcp_keys/revoke_mcp_key/update_mcp_key` + `OAuthConnectionsController`. Setup config endpoint: `GET /api/v1/auth/mcp/config`.
- **Entitlement model:** `narrowed_groups` per key/connection (group membership narrows the toolset); MCPConfig per-domain plug opts (`plug_opts_for_subdomain`, `:mcp_key_required` vs `:mcp_key_optional`). **No rate limits / pricing / quota surface found.**
- **Gap that matters:** OAuth marked partial; docs themselves list the hole — "missing Cursor/VS Code/Desktop recipes"; and nothing documents an external-user signup → key path.

## 3. Bidirectional voice

- **Remote lane (v1-ready):** tobor-voice MCP scope = `voice.<host>/mcp` (`Domains.Voice.MCP`) + `voice-intake.<host>/mcp` (`Domains.VoiceIntake.MCP`) (router lines ~403-417). Tools (already mounted locally here): `Voice_RegisterAgent`, `Voice_SubscribeRoom`, `Voice_SpeakStream`, `Voice_Retract`, `VoiceIntake_SubmitUtterance`, `VoiceIntake_FetchTranscripts`, plus the full `Chat_*` room suite in the same scope. REST for product backends: `POST /voice-intake/utterances`, `GET /voice-intake/transcripts` (router ~662-665). Fallback lanes bidirectional; 503 on one → post via other (memory).
- **Local lane (v2):** `Projects/agents-voice` — TypeScript stdio MCP server `@noizu/agents-voice-mcp` (`server/`, Node >= 20) + Swift SwiftPM daemon `voiced` (`daemon/`) that owns the audio device, per-agent TTS voices, "Sheila" moderation/turn-taking. Daemon binds `http://127.0.0.1:8787` loopback only (`VOICED_PORT`); MCP reaches it via `VOICED_URL`. Provider registry: macOS system TTS default; colo chatterbox/kitten (needs port-forward `127.0.0.1:4123`), alibaba, OpenAI. P1 shipped 2026-09 (`server/` + `daemon/` implemented; repo README "spec docs only" note is stale). Interface contract: `docs/P1-INTERFACE-CONTRACT.md`.
- **Realistic split:** v1 plugin = remote tobor-voice tools only (account + JWT, no local install). v2 = bundle the stdio server + daemon build instructions for actual audio.

## 4. Doc-pointers MCP

- **Repos:** canonical `Portfolio/Apps/Developer/doc-pointers`; `Projects/doc-pointers` twin (bin: `bin/doc-pointers`); worktree `.wt/doc-pointers` @1c7cbac runs `mix doc_pointers.mcp.stdio`.
- **Config on this Mac:** user-level `.mcpServers["doc-pointers"] = {type: "http", url: "http://127.0.0.1:4242"}` (i.e. `localhost:4242/mcp`) — currently ECONNREFUSED (server not running; config is fine).
- **Auth:** none (loopback HTTP, unauthenticated — MCP-SERVICES.md threat table flags this; recommended posture: prefer stdio, bind 127.0.0.1 if HTTP stays; writes behind `--write`).
- **What a plugin must ship:** a local stdio entry (`mix doc_pointers.mcp.stdio` — requires Elixir + deps) or instructions to start the HTTP server; no keys needed. Read tools live; generate/update behind the write flag.

## 5. Pub-sub

- **Skill/command:** monorepo `.claude/commands/pub-sub-test.md` driving **`/Users/keithbrings/Work/Space/Noizu/tools/pub-sub-test/pubsub-monitor.sh`** (monorepo-root `tools/`, confirmed on disk; NOT under agent-kit-mcp — `agent-kit-mcp/tools/` holds only npl-keyboard). Subcommands: listener/publisher/status/stop/up; listener logs tee to `Projects/agent-kit-mcp/backend/.tmp/pubsub/<tag>.log`.
- **Stack (`up` subcommand):** docker `npl-pubsub-pg` (pgvector:pg16, 127.0.0.1:5434), `npl-pubsub-redis` (redis:7, 6380), `npl-pubsub-rmq` (rabbitmq:3-management, AMQP 5673 + mgmt 15673), vhost `bus`, durable topic exchange `events`; durable channels live in the backend DB; in-server wake is Phoenix.PubSub topic `pubsub:<channel_id>` (instant), monitor path is durable-pull @1s. Dev-scratch creds only (guest:guest, npl_dev) — never reuse.
- **MCP surface:** `PubSub_Publish / FetchAll / FetchChannel / Follow / Ack / Overview` already present in BOTH tobor and voice scopes — the plugin can ship pubsub purely as MCP tools, no AMQP client needed.
- **House mod:** `Projects/agent-kit-mcp/mods/pubsub` (+ `claude-mods/pubsub`) — existing Claude mod with per-user cursor state in the host plugin store. A plugin should reuse/marketplace this rather than reinvent.
- **User needs:** an account whose key/connection is narrowed to the pubsub-capable groups; v1 = MCP tools + mod. Raw AMQP (5673) is dev-stack-only — do not expose.

## 6. Semtext

- **Repo:** `Projects/semtext.dev` (`github.com/the-robot-lives/semtext.dev`): format spec + vocabulary + validators (`site/`, `spec/`, `src/`, `themes/`, `data/`), showcase, proposal pipeline (proposals.semtext.dev), deployed Hologram app (`app/`, Phoenix `:semtext`, chart `app/helm/semtext`) serving semtext.dev. Legacy Next.js web retired 2026-11-11.
- **Consumable today:** npm package `semtext` 0.1.0 with bins `semtext-validate` / `semtext-view` (`bin/*.mjs`) — repo-local, **not published to a registry** (no global install found; `semtext` not on PATH; the `semtext focus` CLI used in CLAUDE.md is not resolvable from this sweep — likely a local script/alias outside this account's PATH — flag to planner). `data/bundles.json` + `scripts/build-bundle-map.mjs` = vendored runtime bundles published to **cdn.derobot.is** (references in CHANGELOG + bundle map; docs-site-level CDN doc not found in this sweep). `sem-text-author` skill (in skills repo, `~/.claude/skills/sem-text-author`) ships the authoring digest + validator pointers.
- **Gap:** no published CLI artifact (npm/hex) — an external user must clone the repo; the plugin should either vendor the validator bins or point at CDN bundles + skill.

## 7. Existing onboarding surfaces

- **In-product:** Next.js `frontend/src/app/app/mcp-setup/page.tsx` (one-step setup key + paste-key mint, one-time reveals) and Hologram `/app/profile/mcp-setup`; `GET /api/v1/auth/mcp/config`; `/evals` dashboard. MCP-SERVICES.md calls the copy surface "/app/mcp-keys Claude/Codex/Grok" (older name; page now mcp-setup) and itself lists the missing client recipes.
- **Landing:** `Projects/agent-kit-mcp/design/landing-copy.md` — agentonomi.com conversion copy, audience "builder-fleet-operators", occult register ("agentonomicom" brand rule, Keith 2026-11-28), explicitly allows agent/SDLC vocabulary incl. MCP, tickets, pub/sub, personas. No quickstart/docs page found beyond mcp-setup; INSTALL.md is contributor docker setup, not user onboarding.
- **Gap:** no public "connect your agent in one step" page and no plugin/marketplace exists anywhere yet — the plugin would be the first.

## Biggest v1 risks (planner input)

1. **Credential provisioning (A2):** no external signup/key path — plugin has nothing to configure for a true outsider; v1 either targets fleet machines (keys in dc) or must wait for self-serve minting on agentonomi.com.
2. **Endpoint reachability + auth fragility:** subdomain-routed `<group>.tobor.locker/mcp` URLs and the key→JWT bootstrap are partial ("live-oauth (partial)"); a plugin hardcoding N URLs breaks per client (docs already note missing Cursor/VS Code/Desktop); OAuth connector path would remove most of this.
3. **Half the bundle isn't distributable yet:** doc-pointers (local server, must be run by the user), semtext (no published CLI), agents-voice audio (local daemon build) — shipping them in v1 turns "one download" into a build-from-source exercise; keep v1 = tobor/voice/memory/pubsub MCP + skills, defer local components.

## Candidate v1 shape (for the planner, derived from the above)

Classic plugin: `plugin.json` + `.mcp.json` with HTTP entries for `tobor.locker/mcp` (root discovery), `voice.`/`memory.` subdomains (URLs injected from `GET /api/v1/auth/mcp/config` at setup, not hardcoded) + bundled `skills/` (sem-text-author, pub-sub-test pointer to `tools/pub-sub-test/pubsub-monitor.sh`, lit-dev) + `/mcp-setup` onboarding command that walks the existing setup-key flow + reuse `mods/pubsub`. Gate with `claude plugin validate --strict`; distribute via marketplace.json git-subdir from a new repo (placement per `Portfolio/OVERVIEW.md`).
