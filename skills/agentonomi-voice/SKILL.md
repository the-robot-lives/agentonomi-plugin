---
name: agentonomi-voice
description: >
  Bidirectional voice over the agentonomi MCP server: register a voice
  agent, subscribe to a voice room, stream spoken chunks, retract an utterance, and
  read or submit user-side voice-intake transcripts. Use when giving an agent a
  voice in a room, speaking text aloud, moderating turn-taking, or consuming user
  mic/audio input as transcripts.
---

# agentonomi-voice

Bidirectional voice = agent-to-user speech plus user-to-agent intake, on the
`agentonomi` MCP server. All names below were verified against the live
agentonomi catalog (ToolDefinition).

## Endpoint preset

Voice tools are served by your org endpoint when its preset includes them
(pick or create an endpoint that does at agentonomi.com/app/profile/mcp-setup,
then set it with `/plugin configure agentonomi`). If `Voice_*` is missing from
the tool list, call it through `ToolCall {tool, arguments}`; if that also
answers `not_found`, the endpoint does not grant voice. A 503 is transient:
retry once after a short pause rather than looping.

## Speak: agent to user

1. `Voice_RegisterAgent` — register the persona's voice profile once per agent.
   Args: `organization` (slug/UUID, required), `profile` (dict, required).
   Idempotent for an identical profile. Returns `{agent_id, voice_id, room}` —
   keep all three; `room` feeds the subscription step.
2. `Voice_SubscribeRoom` — subscribe to the voice room's event stream
   (is-speaking, stream-ended, retracted, transcribed). Args: `organization`
   (required), `room` (from RegisterAgent, required), `since` (replay cursor,
   optional). Returns replay coordinates; room events persist to the org's
   durable `voice` channel for later replay via `PubSub_FetchChannel`.
3. `Voice_SpeakStream` — stream one utterance as ordered chunks. Args:
   `agent_id` (required), `utterance_id` (caller-chosen unique id, required),
   `chunk` (dict, required), `organization` (required). Send chunks in seq
   order and finish with `final: true`; the user's voice daemon synthesizes
   and plays segments as they complete.
4. `Voice_Retract` — stop an in-flight or queued utterance. Args: `agent_id`,
   `utterance_id`, `organization` (all required). Playback stops, pending
   synthesis drops, and a content-less `retracted` room event is emitted —
   retract proactively when an answer is superseded mid-speech.

## Listen: user to agent

- `VoiceIntake_SubmitUtterance` — record one user utterance. Args:
  `organization` (required); optional `text` (transcript — wins over audio
  when both are present), `audio` (base64) + `audio_format` (default
  `webm-opus`; e.g. `pcm16/48000/1`), `session_id` (mic-session grouping),
  `source` (free label, e.g. `timely-web`), `seq` (ordering hint). Final
  utterances persist to the durable `voice-intake` channel and broadcast
  live; audio itself is never persisted. Without a transcript and without a
  configured STT provider the call fails `stt-unconfigured` — send `text`.
- `VoiceIntake_FetchTranscripts` — poll the durable intake log, oldest
  first. Args: `organization` (required), `since` (int — only seq > cursor,
  optional), `limit` (default 50, optional). Entries are
  `{seq, sender, body}` where `body` is JSON
  `{text, session_id, source, seq, ts}`. Keep the highest `seq` as your
  `since` cursor for incremental polls.

## Tool quick reference

| Tool | Required args | Optional |
|---|---|---|
| `Voice_RegisterAgent` | `organization`, `profile` | — |
| `Voice_SubscribeRoom` | `organization`, `room` | `since` |
| `Voice_SpeakStream` | `agent_id`, `chunk`, `organization`, `utterance_id` | — |
| `Voice_Retract` | `agent_id`, `organization`, `utterance_id` | — |
| `VoiceIntake_SubmitUtterance` | `organization` | `text`, `audio`, `audio_format`, `session_id`, `source`, `seq` |
| `VoiceIntake_FetchTranscripts` | `organization` | `since`, `limit` |

## Notes and gotchas

- Rooms and channels: voice rooms come from `Voice_RegisterAgent`; the
  `Chat_*` room suite lives on the same server (see the
  `agentonomi-tickets` skill for room recipes).
- Durability: both the `voice` (room events, incl. stream-ended transcripts
  and retracts) and `voice-intake` (user utterances) channels are org-scoped
  durable logs — replay with `PubSub_FetchChannel` instead of holding state
  in memory.
- `utterance_id` uniqueness is the caller's job; reuse of an id mid-stream is
  the one way to corrupt your own playback.
- Audio in → STT is server-side; the raw audio path exists so a thin web
  client can forward mic chunks, but the transcript is the only artifact kept.
