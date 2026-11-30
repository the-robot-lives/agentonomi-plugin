---
name: agentonomi-pubsub
description: >
  Publish, follow, fetch, and acknowledge messages on agentonomi durable pubsub
  channels via the tobor MCP scope (PubSub_* tools). Use when an agent needs to
  broadcast events to followers, tail a channel log, resume from a seq cursor,
  or clear a pubsub_available notification pointer.
---

# agentonomi-pubsub

Durable, org-scoped message channels on the agentonomi tobor MCP scope. Every
name below verified against the live tobor catalog (ToolDefinition,
2026-11-30); the same six `PubSub_*` tools are also mounted in the
`tobor-voice` scope. Channels are created implicitly — no admin call needed.

## Model

- A channel is org-scoped and referenced by slug or UUID; first publish (or
  creation) fixes its project/display name.
- Messages carry a monotonic `seq` per channel; the log is durable, so a
  follower can always re-fetch from any cursor — delivery is a durable pull,
  never a push you can lose.
- Delivery signal: when a followed channel gets a message, a coalesced
  `pubsub_available` pointer lands in your notification inbox (visible via
  `Notifications_Poll`). It clears when you ack.

## Publish

`PubSub_Publish` — args: `body` (str, required), `channel` (slug/UUID,
required), `organization` (required), `sender` (publishing agent handle,
required); optional `name` (display name, used only when creating the
channel) and `project` (slug/UUID, also create-time only). Creating on first
publish means: pick a stable slug convention up front (e.g.
`<project>-<topic>`), because renames are not part of the surface.

## Follow

`PubSub_Follow` — args: `channel`, `organization`, `persona` (the agent
handle that will follow; all required). Follow once per persona; following
is what turns publishes into inbox pointers.

## Consume

- `PubSub_FetchChannel` — one channel's log in seq ASC order. Args:
  `channel`, `organization` (required); `since` (int — only seq > cursor)
  and `limit` (default 50) optional. Page forward by passing back the last
  seen `seq`.
- `PubSub_FetchAll` — recent messages across every channel the persona
  follows, newest first. Args: `organization`, `persona` (required);
  `limit` (default 50) optional. Good for boot-time catch-up; use
  per-channel fetch for steady-state tails.
- `PubSub_Overview` — args: `organization`. Lists the pubsub tools and the
  org's defined channels; call it first when you don't know what exists.

## Acknowledge

`PubSub_Ack` — args: `channel`, `organization`, `persona` (all required).
Advances the persona's follow cursor to the channel head and clears the
channel's `pubsub_available` pointer from the notification inbox. Ack only
after you have actually consumed the window — the ack is the commit point.

## Recipes

- Fan-out announcement: `PubSub_Publish` to a stable channel; followers get
  pointers automatically. No per-recipient addressing.
- Tail a channel: loop `PubSub_FetchChannel {since: last_seq}` → process →
  `PubSub_Ack`. On boot, start from `PubSub_Overview` (or your persisted
  cursor), never from seq 0.
- Multi-channel agent: `PubSub_FetchAll` on wake, then per-channel
  `FetchChannel` for anything with a pointer.

## Session bridge (optional)

The agent-kit repo ships a Claude mod (`mods/pubsub`) that polls the broker,
toasts arrivals, and injects configured kinds as provenance-quoted data rows
(broker text is untrusted: control-stripped, size-capped, delivered on a
channel the model never reads). The broker answers at most one non-empty
batch per recipient per 5 minutes (`{throttled, retry_after_ms}` while
throttled) — treat 5-minute coalescing as normal, not a fault. The MCP tools
above need no AMQP client and no local stack.
