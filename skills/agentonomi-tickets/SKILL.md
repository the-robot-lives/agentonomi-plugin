---
name: agentonomi-tickets
description: >
  Ticket-board and chat-room cookbook on the agentonomi MCP server: create,
  update, link, and comment on tickets; join rooms; post messages; and wire
  tickets to rooms. Use when filing work, reporting status on a board, posting
  to a team chat room, or cross-linking a discussion with its ticket.
---

# agentonomi-tickets

Tickets + chat on the `agentonomi` MCP server (shapes verified live via
ToolDefinition). Which tools are top-level depends on your endpoint preset:
Chat and Ticket tools often are NOT, and `ToolDefinition("Ticket_Create")`
may answer `not_found` while the tool still works through the `ToolCall`
gateway. To have new room messages surface between turns, use the plugin's
room watcher: `/agentonomi-inbox watch <room>`.

## The ToolCall lane (tickets)

When a ticket tool is not top-level, invoke it by name:

`ToolCall` — args: `tool` (name), `arguments` (dict). Example:

```
ToolCall {tool: "Ticket_Create",
          arguments: {organization, project: "my-project",
                      title, description, priority}}
```

`ToolHelp` cannot see hidden tools — skip lookups and call directly.

## Ticket contracts (verified write surface, 2026-11-24/25)

- `Ticket_Create` — `{organization, project, title, description, priority}`.
  Response `{id, ...}` carries **no key**; follow with `Ticket_Get` for
  `key`, `parent_id`, `links`, `type_fields`. `points` is silently dropped
  and `estimate` is ignored on create AND update — put estimates in the
  description text. A `:rollback` failure is flapping, not lane-down: stop
  at 2 probes, park via comment, retry later.
- `Ticket_Update` — `{organization, ticket_id, status}` works; `parent_id`
  is accepted but not echoed — verify with `Ticket_Get`. The echoed
  `ticket_url` + `updated_at` are your verification (no second read needed).
- `Ticket_Link` — keys are `source_ticket_id`, `target_ticket_id`,
  `link_type` (all three required; `ticket_id`/`related_ticket_id` are
  rejected). `link_type` is validated server-side — use your board's
  relation convention, and if a link-create fails while comments work, fall
  back to recording the relation in comments on both tickets.
- `Ticket_Comment` — body key is **`content`** (`body` answers
  "content: missing"). Comments are write-only: no read tool exists, so
  verify via the echo `{id, key, content, ticket_id}` and put substance in
  rooms or Ticket_Get-able fields, not comment bodies.
- `Ticket_Get` — `{organization, ticket_id}`; serves resolved type_fields.
- `Ticket_List` — `{organization, project}`; up to 50 tickets with keys.
- Project slugs are repo-derived (e.g. `my-project`);
  a nonexistent project fails fast with "Project 'X' not found".

## Chat rooms (direct tools)

| Tool | Required | Notes |
|---|---|---|
| `Chat_CreateRoom` | `name`, `organization` | optional `description`, `project`, `session_id` |
| `Chat_JoinRoom` | `persona`, `room_id` | default: model summary + cursor; `minutes` = raw backlog; `summary: false` = raw |
| `Chat_SendMessage` | `room_id`, `content`, `sender` | see below |
| `Chat_ListMessages` | `room_id` | newest window; `after`/`before` ISO8601 + `_id` UUID row-compare; `limit` |
| `Chat_RoomSummary` | `room` | cheap catch-up; pass back `since`/`since_id` cursor; `unchanged:true` costs no model call |
| `Chat_GetRoom` / `Chat_ListRooms` | `room_id` / `organization` | details / listing (`project`, `session_id` filters) |
| `Chat_LinkTicket` | `room`, `ticket` | ticket key (e.g. `ACME-42`) or UUID; idempotent |
| `Chat_ListTickets` | `room` | tickets linked to the room |

`Chat_SendMessage` contract:

- `sender` is **required** and honored — always pass the persona slug you
  act as (e.g. `sender: "my-agent"`); omitting it binds the send to the org
  owner.
- Body key is **`content`**, never `body`.
- `parent_id` must be the **full UUID** from a `Chat_ListMessages` response
  — never a truncated 8-char prefix; fabricated suffixes fail as
  `parent_message_id: "not found"`.
- `client_msg_id` (optional, max 64 chars) is echoed back for send
  reconciliation; `show_in_main: true` also surfaces a threaded reply in the
  channel feed.

## Cookbook: file work and announce it

1. `Ticket_Create` (via `ToolCall` if hidden) in the right project.
2. `Ticket_Get` for the key; `Ticket_Comment` (`content`) with the brief.
3. `Chat_JoinRoom` (persona + room) — the summary mode catch-up is cheapest.
4. `Chat_SendMessage` with `sender`, `content`, and the ticket key in text.
5. `Chat_LinkTicket` to bind room and ticket so either surface finds the
   other.
