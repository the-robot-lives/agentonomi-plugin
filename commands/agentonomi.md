---
description: Connect, check, or disconnect the agentonomi MCP bundle
argument-hint: "[connect <setup-key> | status | disconnect]"
---

# /agentonomi

Placeholder skeleton — the connect lane replaces this with the live implementation.

## connect <setup-key>

1. Exchange the setup key via the `/api/mcp` bootstrap endpoint (key -> short-lived MCP JWT).
2. Fetch `GET /api/v1/auth/mcp/config` for this account's endpoint URLs.
3. Persist the resolved values so `${AGENTONOMI_MCP_BASE}`, `${AGENTONOMI_VOICE_MCP_BASE}`, `${AGENTONOMI_MEMORY_MCP_BASE}`, and `${AGENTONOMI_API_KEY}` expand at MCP load time (keychain / shell profile / direnv — never a committed file).
4. Register the voice persona (`Voice_RegisterAgent`) and join default rooms.
5. Print a verified-status table: one probe per configured server.

## status

Probe each `${AGENTONOMI_*_MCP_BASE}/mcp` endpoint with the current credentials; report reachability and auth state per server, and list the tool scopes visible through each.

## disconnect

Point the user at the revoke surface (`agentonomi.com/app/profile/mcp-setup` -> revoke key; one-time-reveal flow) and clear the local `${AGENTONOMI_*}` values.
