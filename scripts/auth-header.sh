#!/bin/sh
# headersHelper for the agentonomi MCP server.
#
# OAuth is the default: with no key in the environment this prints {} and
# Claude Code runs the server's OAuth sign-in (/mcp -> agentonomi -> Authenticate).
#
# Key fallback (headless runners, CI): export a setup key minted at
# https://agentonomi.com/app/profile/mcp-setup as AGENTONOMI_API_KEY.
# TOBOR_LOCKER_AUTH_TOKEN is accepted as an alias (older mcp-setup snippets).
# The key is written only to stdout for Claude Code; never log or echo it.
key="${AGENTONOMI_API_KEY:-${TOBOR_LOCKER_AUTH_TOKEN:-}}"
if [ -z "$key" ]; then
  printf '{}\n'
  exit 0
fi
case "$key" in
  *[!A-Za-z0-9._~+/=-]*)
    echo "agentonomi: AGENTONOMI_API_KEY holds characters a bearer token cannot; ignoring it" >&2
    printf '{}\n'
    exit 0
    ;;
esac
printf '{"Authorization":"Bearer %s"}\n' "$key"
