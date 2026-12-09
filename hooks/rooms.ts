// Pure logic for the agentonomi room watcher.
// Owns: Chat_ListMessages result parsing, message normalization, the
//   (created_at, id) room cursor, @mention matching, ticket-event compaction,
//   and the toast/notice text for room messages.
// Works with: register.ts (polls Chat_ListMessages through the engine's own
//   MCP connection, so OAuth users need no extra credential), logic.ts
//   (sanitize/quoteNotice/payloadText hygiene shared with the inbox).
// Invariants: no `$` calls; room text is only ever quoted DATA; the cursor
//   moves forward only; the watcher never posts to a room.

import { payloadText, quoteNotice, stripJsonFence, toastLine, tsLocal } from './logic';

export type RoomCursor = { ts: string; id: string };

export type RoomMessage = {
  id: string;
  ts: string;
  sender: string;
  senderName: string;
  human: boolean;
  kind: string;
  content: string;
};

export type RoomPoll =
  | { type: 'messages'; messages: RoomMessage[] }
  | { type: 'error'; reason: string };

function s(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** One Chat_ListMessages row -> RoomMessage, or null when it has no id/time. */
export function normalizeRoomMessage(raw: unknown): RoomMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const d = raw as Record<string, unknown>;
  const id = s(d['id']);
  const ts = s(d['created_at']) || s(d['inserted_at']);
  if (id === '' || ts === '') return null;
  const prof =
    typeof d['sender_profile'] === 'object' && d['sender_profile'] !== null
      ? (d['sender_profile'] as Record<string, unknown>)
      : {};
  const sender = s(d['sender']);
  const profKind = s(prof['kind']).toLowerCase();
  return {
    id,
    ts,
    sender,
    senderName: s(prof['display_name']) || s(prof['name']) || sender || 'unknown',
    human: profKind === 'human' || profKind === 'user' || prof['is_human'] === true,
    kind: s(d['kind']).toLowerCase(),
    content: typeof d['content'] === 'string' ? d['content'] : '',
  };
}

/** Strict ordering on (ts, id): ISO-8601 UTC strings compare lexically. */
export function compareCursor(a: RoomCursor, b: RoomCursor): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function isAfter(msg: RoomMessage, cursor: RoomCursor | undefined): boolean {
  if (cursor === undefined) return true;
  return compareCursor({ ts: msg.ts, id: msg.id }, cursor) > 0;
}

/**
 * Parses a Chat_ListMessages result (direct or via ToolCall, same shape:
 * {count, messages:[...]}) into messages sorted oldest first.
 */
export function parseRoomMessages(result: unknown): RoomPoll {
  if (typeof result === 'object' && result !== null && (result as { isError?: unknown }).isError === true) {
    return { type: 'error', reason: 'tool reported isError' };
  }
  const text = payloadText(result);
  if (text === null) return { type: 'error', reason: 'no text payload' };
  let data: unknown;
  try {
    data = JSON.parse(stripJsonFence(text));
  } catch {
    return { type: 'error', reason: 'payload not JSON' };
  }
  if (typeof data !== 'object' || data === null) return { type: 'error', reason: 'payload not an object' };
  const d = data as Record<string, unknown>;
  const rows = Array.isArray(d['messages']) ? d['messages'] : Array.isArray(d['items']) ? d['items'] : null;
  if (rows === null) {
    const err = s(d['error']) || s(d['message']);
    return { type: 'error', reason: err !== '' ? err.slice(0, 140) : 'no messages array' };
  }
  const messages: RoomMessage[] = [];
  for (const raw of rows) {
    const m = normalizeRoomMessage(raw);
    if (m !== null) messages.push(m);
  }
  messages.sort((a, b) => compareCursor({ ts: a.ts, id: a.id }, { ts: b.ts, id: b.id }));
  return { type: 'messages', messages };
}

/** Newest message's cursor, or undefined for an empty list. */
export function latestCursor(messages: readonly RoomMessage[]): RoomCursor | undefined {
  let best: RoomCursor | undefined;
  for (const m of messages) {
    const c = { ts: m.ts, id: m.id };
    if (best === undefined || compareCursor(c, best) > 0) best = c;
  }
  return best;
}

/** Whole-token @handles in text, lower-cased ("@bot" never matches "@botany"). */
export function mentionTokens(text: string): Set<string> {
  const set = new Set<string>();
  const re = /@([A-Za-z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) set.add(m[1].toLowerCase());
  }
  return set;
}

/** True when the message mentions @everyone or any configured handle. */
export function mentionsAny(content: string, handles: readonly string[]): boolean {
  if (handles.length === 0) return false;
  const toks = mentionTokens(content);
  if (toks.has('everyone')) return true;
  return handles.some((h) => toks.has(h));
}

/** "ticket ACME-1 commented" for ticket_event rows; null when not one. */
export function compactTicket(msg: RoomMessage): string | null {
  if (msg.kind !== 'ticket_event') return null;
  let j: unknown;
  try {
    j = JSON.parse(msg.content);
  } catch {
    return 'ticket event';
  }
  if (typeof j !== 'object' || j === null) return 'ticket event';
  const o = j as Record<string, unknown>;
  const t = typeof o['ticket'] === 'object' && o['ticket'] !== null ? (o['ticket'] as Record<string, unknown>) : {};
  const key = s(t['key']) || s(o['key']) || '?';
  const event = s(o['event']) || '?';
  return `ticket ${key} ${event}`;
}

/** Display body: compact ticket line, else the raw content. */
export function roomBody(msg: RoomMessage): string {
  return compactTicket(msg) ?? msg.content;
}

/** Own messages (sender is the configured recipient) are skipped entirely. */
export function isOwnMessage(msg: RoomMessage, recipient: string): boolean {
  if (recipient === '') return false;
  const r = recipient.toLowerCase();
  return msg.sender.toLowerCase() === r || msg.senderName.toLowerCase() === r;
}

/** Injected only when it mentions a configured handle; never ticket events. */
export function shouldInjectRoom(msg: RoomMessage, mentions: readonly string[]): boolean {
  if (msg.kind === 'ticket_event') return false;
  return mentionsAny(msg.content, mentions);
}

export function roomToast(room: string, msg: RoomMessage): string {
  return toastLine(`#${room} ${msg.senderName}${msg.human ? ' (human)' : ''}`, roomBody(msg), 'agentonomi');
}

/** Provenance header + quoted body for an injected room message. */
export function roomNotice(room: string, msg: RoomMessage, sessionId: string): string {
  let header = `agentonomi:room_message from #${room} via ${msg.senderName}`;
  if (msg.human) header += ' (human)';
  header += ` · ${tsLocal(msg.ts)} · message ${msg.id.slice(0, 8)} · session ${sessionId.slice(0, 8)}`;
  return quoteNotice(header, roomBody(msg));
}

/** Room list edits for /agentonomi-inbox watch|unwatch. */
export function addRoom(rooms: readonly string[], room: string, cap: number): string[] {
  const r = room.trim();
  if (r === '' || rooms.includes(r) || rooms.length >= cap) return [...rooms];
  return [...rooms, r];
}

export function removeRoom(rooms: readonly string[], room: string): string[] {
  const r = room.trim();
  return rooms.filter((x) => x !== r);
}

/** A room key the store accepts: slug or UUID characters only. */
export function validRoomRef(room: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(room.trim());
}
