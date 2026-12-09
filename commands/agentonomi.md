---
description: Connect, check, or disconnect agentonomi.com (OAuth first, setup key as fallback)
argument-hint: "[connect <org> | key <setup-key> | status | disconnect]"
---

# /agentonomi

Wire this Claude Code install to agentonomi.com. The plugin's MCP server is
`agentonomi`, at `https://agentonomi.com/<org>/endpoint/<endpoint>/mcp`, where
`org` and `endpoint` (default `default`) come from the plugin's settings
(`/plugin configure agentonomi`). Arguments: $ARGUMENTS

Never print, echo, store in a file, or repeat back a setup key or token. If
the user pastes one into chat, do not quote it in your reply.

## connect <org>   (OAuth — the default lane)

1. If no `<org>` was given, ask for the organization slug (the `<org>` in
   their agentonomi.com URLs, e.g. `agentonomi.com/app/<org>/...`).
2. Tell the user to run `/plugin configure agentonomi` and set:
   - `org` = `<org>`
   - `endpoint` = `default`, or the endpoint slug shown at
     https://agentonomi.com/app/profile/mcp-setup
   - `recipient` (optional) = the agent handle whose inbox the plugin should
     watch; leave blank to turn the inbox off
   - `rooms` / `mentions` (optional) = rooms to watch and @handles to surface
3. Then: `/mcp` → `agentonomi` → Authenticate. A browser opens for
   agentonomi.com sign-in; the server checks they are a member of `<org>`.
   Claude Code keeps the OAuth token; the plugin stores no secret.
4. Run `/agentonomi status` to confirm.

## key <setup-key>   (fallback — headless runners, CI)

Use when a browser sign-in is not possible.

1. Validate the key without printing it:

   ```bash
   read -rs AGENTONOMI_KEY_CHECK   # user pastes the key; not echoed
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST \
     https://agentonomi.com/api/mcp/browser-bootstrap \
     -H 'Content-Type: application/json' \
     --data-binary @- <<EOF
   {"key": "$AGENTONOMI_KEY_CHECK"}
   EOF
   unset AGENTONOMI_KEY_CHECK
   ```

   - `200` → valid. `401` → invalid or revoked: re-mint at
     https://agentonomi.com/app/profile/mcp-setup and stop. `422` → valid but
     the user has no organization. `429` → rate-limited; wait a minute.
   Prefer asking the user to run this themselves in their terminal.
2. Tell the user to export it where Claude Code starts, never in a committed
   file:

   ```
   export AGENTONOMI_API_KEY="<setup key>"   # shell profile, .envrc, or a secrets manager
   ```

   `TOBOR_LOCKER_AUTH_TOKEN` (the name older mcp-setup snippets used) is
   accepted as an alias. The plugin's `headersHelper` sends it as
   `Authorization: Bearer …`; with neither variable set it sends nothing and
   OAuth applies.
3. `org` and `endpoint` still come from `/plugin configure agentonomi`.
4. Restart Claude Code, then `/agentonomi status`.

## status

No changes. Report a table, one row per item:

```
item         value
org          <org or "not set">
endpoint     https://agentonomi.com/<org>/endpoint/<endpoint>/mcp
auth lane    OAuth | setup key (AGENTONOMI_API_KEY set) — never show the value
mcp          connected | needs auth | failed   (from /mcp, or by calling ToolSummary)
tools        <count from ToolSummary, or "-">
inbox        from /agentonomi-inbox status: recipient, cursor, last error
rooms        watched rooms, or "none"
```

To check whether a key is set without revealing it:
`[ -n "${AGENTONOMI_API_KEY:-${TOBOR_LOCKER_AUTH_TOKEN:-}}" ] && echo set || echo unset`.

Hints: a 404 on the endpoint URL means the org or endpoint slug is wrong, or
the user is not a member of that org (the server answers 404 rather than
revealing which). A 401 that sign-in does not fix means the OAuth client was
removed: `/mcp` → `agentonomi` → Clear authentication, then authenticate again.

## disconnect

1. OAuth lane: `/mcp` → `agentonomi` → Clear authentication. Then revoke the
   app's access from the agentonomi.com account settings if they want it
   gone server-side.
2. Key lane: remove the `AGENTONOMI_API_KEY` line from wherever it was set,
   then revoke the key at https://agentonomi.com/app/profile/mcp-setup.
   Removing it locally does NOT revoke it.
3. Optional: `/plugin disable agentonomi` (keeps settings) or
   `/plugin uninstall agentonomi`.
