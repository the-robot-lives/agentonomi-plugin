---
description: Connect, check, or disconnect the agentonomi MCP bundle
argument-hint: "[connect <setup-key> | status | disconnect]"
---

# /agentonomi

Wire the agentonomi MCP bundle (tobor core + voice + memory) into this Claude Code install.
Config lives in env vars — `AGENTONOMI_MCP_BASE`, `AGENTONOMI_VOICE_MCP_BASE`,
`AGENTONOMI_MEMORY_MCP_BASE`, `AGENTONOMI_API_KEY` — which the bundled `.mcp.json`
expands at MCP load time (Claude Code expands `${VAR}` in http-server `url` and
`headers`). Store them in your shell profile, direnv `.envrc`, or the macOS keychain
(`security add-generic-password` + a profile line). Never commit a key file.

Backend facts this command relies on (verified against
`agent-kit-mcp/backend/lib/noizu_prompt_lingua_web/`):

- `POST /api/mcp/browser-bootstrap` body `{"key": "<raw key>"}` — unauthenticated,
  rate-limited; verifies the raw MCP API key (bcrypt-verified server-side) and returns
  `{token, org_id, url, expires_at}`. `url` is `wss://<host>/socket` — the `host` here
  is the deployment host all MCP subdomains hang off. (BrowserSessionController:35.)
- `POST /api/mcp/token` — same exchange, gated by `MCP_API_KEY_MINT_ENABLED` (410 when
  disabled). Prefer `browser-bootstrap`; it has no feature gate.
- `GET /api/v1/auth/mcp/config` returns the canonical server URL list, but it sits
  behind the `:authenticated` session pipeline (router.ex:601-638) — an MCP key/JWT
  does NOT authorize it. Only call it if you also have a browser session cookie;
  otherwise derive URLs from the bootstrap host per the pattern below.
- The `/mcp` endpoints accept the **raw** MCP API key directly as
  `Authorization: Bearer <raw key>` (McpKeyAuth verifies raw keys, not just JWTs) —
  so `AGENTONOMI_API_KEY` stores the long-lived raw key, never the short-lived JWT.

## connect <setup-key>

1. Verify the key and discover the host:

   ```bash
   read -r KEY <<'EOF'
   <setup-key pasted by the user — never into a committed file>
   EOF
   curl -sS -X POST "https://agentonomi.com/api/mcp/browser-bootstrap" \
     -H 'Content-Type: application/json' \
     --data-raw "{\"key\": \"$KEY\"}"
   ```

   - HTTP 200: parse `url` → strip `wss://` and `/socket` → `HOST`. Report org_id.
   - HTTP 401: the key is invalid or expired — tell the user to re-mint at
     `https://agentonomi.com/app/profile/mcp-setup` and stop.
   - HTTP 422: key valid but the user has no organization — stop and point them at
     the site.

2. Derive the base URLs (the deployed default packaging serves each scope at a
   subdomain of the bootstrap host, `https://<scope>.<host>/mcp`):

   - `AGENTONOMI_MCP_BASE=https://$HOST` (root aggregator at the bare host)
   - `AGENTONOMI_VOICE_MCP_BASE=https://voice-intake.$HOST` (voice rooms + intake;
     `voice.$HOST` is the alternate scope — try it if voice-intake 404s)
   - `AGENTONOMI_MEMORY_MCP_BASE=https://memory.$HOST`
   - `AGENTONOMI_API_KEY=$KEY` (the raw key — see above)

   If the user also has a signed-in browser session, optionally `GET
   https://agentonomi.com/api/v1/auth/mcp/config` (with the session cookie) and use
   its `servers[].url` list in place of the derived values — it is authoritative for
   custom-scoped accounts.

3. Instruct the user where to store the values WITHOUT echoing the key: print the
   three URL vars plainly, and for the key print only a placeholder, e.g.

   ```
   # shell profile (replace <KEY> by pasting from your password manager — do not
   # paste the key into chat or a committed file):
   export AGENTONOMI_MCP_BASE="https://<host>"
   export AGENTONOMI_VOICE_MCP_BASE="https://voice-intake.<host>"
   export AGENTONOMI_MEMORY_MCP_BASE="https://memory.<host>"
   export AGENTONOMI_API_KEY="<raw setup key>"
   ```

   Keychain alternative: `security add-generic-password -s agentonomi-api-key -a $USER -w`
   then load it in the profile via `security find-generic-password -s agentonomi-api-key -w`.
   Remind the user the key is one-time-revealed on the mint page — if it was never
   saved, re-mint before closing the tab.

4. Register the voice persona: with the agentonomi MCP servers loaded (restart Claude
   Code so `.mcp.json` picks up the env), call `Voice_RegisterAgent` on the
   `tobor-voice` scope for the user's persona. Do this from the MCP tools, not curl.
   Until the restart has happened, tell the user to restart and re-run
   `/agentonomi status` to finish verification.

5. Print the verified-status table (same shape as `status` below). For each server
   report: URL shape, auth OK/FAIL, tool count. Probe with:

   ```bash
   curl -sS -o /dev/null -w '%{http_code}' -X POST "$BASE/mcp" \
     -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     --data-raw '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"agentonomi-connect","version":"0.1.0"}}}'
   ```

   - 200 → auth OK (then `tools/list` for the count)
   - 401/403 → auth FAIL (bad/revoked key, or key narrowed_groups exclude this scope)
   - 404/DNS fail → wrong host shape; re-check derived URL vs `/app/profile/mcp-setup`.

## status

No mutation. For each of the three `AGENTONOMI_*_MCP_BASE` values: probe `initialize`
as above, report auth OK/FAIL, then `tools/list` and report the tool count (a
`tools/list` follow-up on the same connection). Missing env vars → report "not
configured" rows rather than failing. End with the table:

```
server        url                                   auth   tools
tobor         https://<host>/mcp                    OK     142
tobor-voice   https://voice-intake.<host>/mcp       OK     37
tobor-memory  https://memory.<host>/mcp             FAIL   -
```

Auth FAIL with a 403 usually means the key's `narrowed_groups` excludes the scope —
the fix lives on the key's toolset config at `/app/profile/mcp-setup`, not here.

## disconnect

1. Clear local config: remove the four `AGENTONOMI_*` lines from wherever they were
   stored (shell profile / `.envrc`), and delete the keychain entry with
   `security delete-generic-password -s agentonomi-api-key`. Never print the key
   while clearing it.
2. Point revocation at the mint page: `https://agentonomi.com/app/profile/mcp-setup`
   → revoke the key (one-time-reveal flow). Local env cleanup does NOT revoke
   server-side access — the user must revoke there.
3. Remind the user to restart Claude Code so the MCP servers unload.
