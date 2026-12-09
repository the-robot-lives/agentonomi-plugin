// Pure logic for the agentonomi inbox poller.
// Owns: userConfig resolution + narrow-only remote merge (agentonomi.com only),
//   Notifications_Get/Poll parsing, item normalization, untrusted-text hygiene
//   (strip/redact/cap), provenance quoting, cursor/throttle/backoff/breaker math.
// Works with: register.ts (wires these to `$`), rooms.ts (room watcher logic,
//   reuses sanitize/quoteNotice from here).
// Invariants: no `$` calls; broker text is only ever quoted DATA, never
//   instructions; remote config can narrow, never widen; no org/recipient
//   defaults (the inbox stays off until the user configures them).
//
// No `$` calls in here — the plugin test harness runs pure functions only,
// so everything the tests must cover lives in this module. `register.ts`
// wires these into the engine.

// --- config ---

/** The MCP server this plugin's .mcp.json registers, as `/mcp` names it. */
export const DEFAULT_SERVER = 'plugin:agentonomi:agentonomi';

/** Hard cap on watched rooms: one Chat_ListMessages call per room per tick. */
export const MAX_ROOMS = 10;

export const DEFAULTS = {
  // No org or recipient default: the inbox stays off until the user sets them.
  org: '',
  recipient: '',
  channels: '',
  // Notify direct messages arrive with kind "dm"; chat_message kept for
  // broader events. userConfig may narrow the list.
  injectKinds: 'dm, chat_message',
  remoteConfigUrl: '',
  pollSeconds: 20,
  server: DEFAULT_SERVER,
  rooms: '',
  mentions: '',
} as const;

export const MIN_POLL_SECONDS = 5;
export const MAX_POLL_SECONDS = 600;
/** Remote config re-fetch cadence (spec: every 5 min). */
export const REMOTE_REFRESH_MS = 5 * 60 * 1000;
/** Injection row total cap, characters. */
export const BODY_CAP = 2048;
/** Toast body preview, characters after the kind prefix. */
export const TOAST_BODY_CHARS = 60;
/** In-memory dedupe ring cap (spec: last 50 events). */
export const CACHE_CAP = 50;

export type ResolvedConfig = {
  org: string;
  recipient: string;
  channels: string[];
  injectKinds: string[];
  remoteConfigUrl: string;
  pollSeconds: number;
  pollMs: number;
  server: string;
  rooms: string[];
  mentions: string[];
};

/** Inbox poller runs only when both an org and a recipient are configured. */
export function inboxEnabled(cfg: ResolvedConfig): boolean {
  return cfg.org !== '' && cfg.recipient !== '';
}

/** Room watcher runs only when an org is configured. */
export function roomsEnabled(cfg: ResolvedConfig): boolean {
  return cfg.org !== '';
}

/** "a,b , c" -> ["a","b","c"]; deduped, empty parts dropped. */
export function splitList(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const out: string[] = [];
  for (const part of value.split(',')) {
    const slug = part.trim();
    if (slug !== '' && !out.includes(slug)) out.push(slug);
  }
  return out;
}

/**
 * "@a, B ,@a" -> ["a","b"]: no leading @, lower-case, deduped, at most 20
 * handles of at most 64 chars (the server's mention limits).
 */
export function parseMentionList(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const out: string[] = [];
  for (const part of value.split(',')) {
    const tok = part.trim().replace(/^@+/, '').toLowerCase().slice(0, 64);
    if (tok !== '' && !out.includes(tok)) out.push(tok);
  }
  return out.slice(0, 20);
}

export function clampPollSeconds(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULTS.pollSeconds;
  return Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(n)));
}

function str(value: unknown, fallback: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  return s === '' ? fallback : s;
}

// --- remote config gating ---

/**
 * The only hosts a remote config URL may point at: agentonomi.com, exact
 * match (no subdomains, no other domains). Remote config is default-off; a
 * local userConfig value is the only way to enable it.
 */
export const REMOTE_HOST_ALLOWLIST = ['agentonomi.com'] as const;

/**
 * A remote config URL is usable only over https, with no credentials
 * embedded, from a host on the built-in allowlist (exact host match). Anything
 * else fails CLOSED to remote-config-off: the value is dropped here before any
 * fetch path can see it.
 */
export function remoteUrlAllowed(url: string, allowlist: readonly string[] = REMOTE_HOST_ALLOWLIST): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  const host = parsed.hostname.toLowerCase();
  return allowlist.some((entry) => host === entry.trim().toLowerCase());
}

/** First present key wins: lets the mod read snake_case userConfig keys. */
function pick(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined) return o[k];
  return undefined;
}

/**
 * userConfig options -> runtime config. Fails closed to defaults per field:
 * a missing/blank/ill-typed value never fails the load (the harness refuses
 * required fields with no value, so nothing here may be load-fatal).
 */
export function resolveUserConfig(options: Record<string, unknown> | undefined | null): ResolvedConfig {
  const o: Record<string, unknown> = options ?? {};
  const pollSeconds = clampPollSeconds(pick(o, 'poll_seconds', 'pollSeconds'));
  const kinds = pick(o, 'inject_kinds', 'injectKinds');
  const remote = str(pick(o, 'remote_config_url', 'remoteConfigUrl'), '');
  const rooms = pick(o, 'rooms');
  const mentions = pick(o, 'mentions');
  return {
    org: str(o['org'], DEFAULTS.org),
    recipient: str(o['recipient'], DEFAULTS.recipient),
    // A key the config omitted falls back to its DEFAULT; a key present but
    // blank means the user turned the list off deliberately -> empty.
    channels: splitList(o['channels'] === undefined ? DEFAULTS.channels : o['channels']),
    injectKinds: splitList(kinds === undefined ? DEFAULTS.injectKinds : kinds),
    remoteConfigUrl: remoteUrlAllowed(remote) ? remote : '',
    pollSeconds,
    pollMs: pollSeconds * 1000,
    server: str(pick(o, 'mcp_server', 'server'), DEFAULTS.server),
    rooms: splitList(rooms === undefined ? DEFAULTS.rooms : rooms).slice(0, MAX_ROOMS),
    mentions: parseMentionList(mentions === undefined ? DEFAULTS.mentions : mentions),
  };
}

export type MergeResult = {
  config: ResolvedConfig;
  ok: boolean;
  error?: string;
  applied: string[];
};

/**
 * Merge a remote JSON config over the userConfig base. Remote may set
 * channels / injectKinds / pollSeconds only; anything else is ignored (the
 * URL and its allowlist are local-only — a remote payload can never repoint
 * the fetch target). injectKinds is NARROW-ONLY: the remote list
 * is intersected with the local one, so widening is structurally impossible.
 * Any fetch/parse/type problem fails OPEN to the base config (ok: false).
 */
export function mergeRemoteConfig(base: ResolvedConfig, rawText: unknown): MergeResult {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    return { config: base, ok: false, error: 'remote config empty', applied: [] };
  }
  let data: unknown;
  try {
    data = JSON.parse(stripJsonFence(rawText));
  } catch {
    return { config: base, ok: false, error: 'remote config not JSON', applied: [] };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { config: base, ok: false, error: 'remote config not an object', applied: [] };
  }
  const d = data as Record<string, unknown>;
  const merged: ResolvedConfig = { ...base };
  const applied: string[] = [];
  if (typeof d['channels'] === 'string') {
    merged.channels = splitList(d['channels']);
    applied.push('channels');
  }
  if (typeof d['injectKinds'] === 'string') {
    // narrow-only merge — a hostile payload can turn kinds off,
    // never on.
    merged.injectKinds = narrowInjectKinds(base.injectKinds, splitList(d['injectKinds']));
    applied.push('injectKinds (narrow-only)');
  }
  if (typeof d['pollSeconds'] === 'number') {
    merged.pollSeconds = clampPollSeconds(d['pollSeconds']);
    merged.pollMs = merged.pollSeconds * 1000;
    applied.push('pollSeconds');
  }
  return { config: merged, ok: true, applied };
}

// --- text hygiene (untrusted event bodies) ---

/**
 * Drops C0 controls (except \n and \t), \r, and C1 controls. Everything else
 * passes through; sizing happens after.
 */
export function stripControl(text: unknown): string {
  if (typeof text !== 'string') return '';
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a) {
      out += ch;
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      // dropped control
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Redacts obvious token-shaped strings (20+ of [A-Za-z0-9_-]) as [redacted].
 * Over-matches on long words by design: toasts and injections must never
 * carry a credential.
 */
export function redactTokens(text: string): string {
  return text.replace(/[A-Za-z0-9_-]{20,}/g, '[redacted]');
}

/** stripControl + redactTokens, the minimum hygiene for any surfaced text. */
export function sanitize(text: unknown): string {
  return redactTokens(stripControl(text));
}

/** One-line toast form: `agentonomi <kind>: <first 60 chars>`, sanitized. */
export function toastLine(kind: string, body: unknown, prefix: string = 'agentonomi'): string {
  const clean = sanitize(body).replace(/[\n\t]+/g, ' ').trim();
  const cut = cutChars(clean, TOAST_BODY_CHARS);
  const suffix = clean.length > cut.length ? '…' : '';
  return `${prefix} ${kind}: ${cut}${suffix}`;
}

// --- matching ---

/** Exact (case-insensitive) kind match; `*` in the list matches everything. */
export function matchesKind(kind: string, injectKinds: readonly string[]): boolean {
  if (injectKinds.length === 0) return false;
  const k = kind.trim().toLowerCase();
  if (k === '') return false;
  return injectKinds.some((want) => want === '*' || want.toLowerCase() === k);
}

/** Empty filter = every channel passes; otherwise trimmed slug membership. */
export function inChannelFilter(channel: string, channels: readonly string[]): boolean {
  if (channels.length === 0) return true;
  const c = channel.trim();
  if (c === '') return false;
  return channels.includes(c);
}

// --- poll response parsing ---

/**
 * The verified broker envelope (Notifications_Get, live): {"count", "recipient",
 * "notifications": [...], "next_cursor": <integer>, "throttled": false}.
 * "items" is kept as a defensive fallback key.
 */
export type NormalizedItem = {
  key: string;
  kind: string;
  channel: string;
  sender: string;
  subjectId: string;
  subjectType: string;
  /** Compact JSON of a non-empty payload object; '' when absent/empty. */
  payload: string;
  body: string;
  ts: string;
};

export type PollOutcome =
  | { type: 'items'; items: NormalizedItem[]; nextCursor: number | string }
  | { type: 'empty'; nextCursor?: number | string }
  | { type: 'throttled'; retryAfterMs: number }
  | { type: 'error'; reason: string };

/** Concatenated text of an McpToolResult, preferring structuredContent. */
export function payloadText(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { structuredContent?: unknown; content?: unknown };
  if (r.structuredContent !== undefined && r.structuredContent !== null) {
    try {
      return JSON.stringify(r.structuredContent);
    } catch {
      // fall through to text blocks
    }
  }
  if (!Array.isArray(r.content)) return null;
  const texts: string[] = [];
  for (const block of r.content) {
    if (typeof block === 'object' && block !== null) {
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    }
  }
  return texts.length === 0 ? null : texts.join('\n');
}

/** Strips a ```json fence if the whole payload is fenced. */
export function stripJsonFence(text: string): string {
  const t = text.trim();
  const m = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(t);
  return m && m[1] !== undefined ? m[1].trim() : t;
}

function asCursor(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value !== '') return value;
  return undefined;
}

/**
 * Parses a Notifications_Get / Notifications_Poll MCP result into a PollOutcome.
 * Both shapes handled: `{items, next_cursor}` and `{throttled, retry_after_ms}`.
 */
export function parsePollResult(result: unknown): PollOutcome {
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

  if (d['throttled'] === true) {
    const raw = typeof d['retry_after_ms'] === 'number' ? d['retry_after_ms'] : Number(d['retry_after_ms']);
    const ms = Number.isFinite(raw) && raw > 0 ? raw : 60_000;
    return { type: 'throttled', retryAfterMs: ms };
  }

  const nextCursor = asCursor(d['next_cursor']);
  const rawItems = Array.isArray(d['notifications'])
    ? d['notifications']
    : Array.isArray(d['items'])
      ? d['items']
      : undefined;
  if (rawItems === undefined) {
    // No items array at all: treat as an empty poll, cursor kept if given.
    return nextCursor === undefined ? { type: 'empty' } : { type: 'empty', nextCursor };
  }
  const items: NormalizedItem[] = [];
  for (const raw of rawItems) {
    const item = normalizeItem(raw);
    if (item !== null) items.push(item);
  }
  if (items.length === 0 && nextCursor === undefined) return { type: 'empty' };
  if (items.length === 0) return { type: 'empty', nextCursor };
  return nextCursor === undefined
    ? { type: 'error', reason: 'items without next_cursor' }
    : { type: 'items', items, nextCursor };
}

function pickString(raw: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

/** Nullable string-or-number field -> trimmed string; null/undefined/other -> ''. */
function nullableStr(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** Non-empty object -> compact JSON; empty object, null, or anything else -> ''. */
function payloadJson(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return '';
  const keys = Object.keys(value);
  if (keys.length === 0) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/**
 * Exact-shape reader for the verified broker item: {id, read, seq, seen,
 * body, kind, sender, subject_id|null, payload:{}, inserted_at, subject_type|null}.
 * Unknown extra fields are ignored; the secondary probes are defensive only.
 * Returns null only for non-object rows.
 */
export function normalizeItem(raw: unknown): NormalizedItem | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const d = raw as Record<string, unknown>;
  let body = pickString(d, ['body', 'text']);
  if (body === '') {
    const content = d['content'];
    if (typeof content === 'string' && content.trim() !== '') body = content.trim();
    else if (typeof content === 'object' && content !== null) {
      try {
        body = JSON.stringify(content);
      } catch {
        body = '';
      }
    }
  }
  const ts = pickString(d, ['inserted_at', 'created_at', 'timestamp', 'ts']);
  let key = pickString(d, ['id']);
  if (key === '' && typeof d['seq'] === 'number' && Number.isFinite(d['seq'])) key = `seq:${d['seq']}`;
  if (key === '') key = `${ts}|${body.slice(0, 80)}`;
  if (body === '' && key === '|') return null;
  return {
    key,
    kind: pickString(d, ['kind', 'event_kind']).toLowerCase(),
    channel: pickString(d, ['channel', 'channel_slug', 'channel_name', 'room']),
    sender: pickString(d, ['sender', 'from']),
    subjectId: nullableStr(d['subject_id']),
    subjectType: nullableStr(d['subject_type']),
    payload: payloadJson(d['payload']),
    body,
    ts,
  };
}

// --- provenance formatting ---

/**
 * Broker ts (ISO-8601 UTC, e.g. 2026-10-18T14:56:24Z) rendered in LOCAL time
 * (house convention); unparseable input passes through unchanged.
 */
export function tsLocal(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** "ticket" + "42" -> "ticket:42"; either side alone stands in; both empty -> ''. */
function subjectLabel(subjectType: string, subjectId: string): string {
  if (subjectType !== '' && subjectId !== '') return `${subjectType}:${subjectId}`;
  return subjectType !== '' ? subjectType : subjectId;
}

/**
 * The injection row: line 1 provenance header, then the body (plus a payload
 * line when the item carries one) as block-quoted DATA. Never phrased as
 * instructions; capped at `cap` chars total with an explicit `(truncated)`
 * marker.
 */
export function provenanceNotice(
  item: NormalizedItem,
  sessionId: string,
  nowIso: string,
  cap: number = BODY_CAP,
): string {
  const source = item.channel !== '' ? item.channel : 'inbox';
  let header = `agentonomi:${item.kind !== '' ? item.kind : 'event'} from ${source}`;
  if (item.sender !== '') header += ` via ${item.sender}`;
  header += ` · ${tsLocal(item.ts !== '' ? item.ts : nowIso)}`;
  const subject = subjectLabel(item.subjectType, item.subjectId);
  if (subject !== '') header += ` · subject ${subject}`;
  header += ` · session ${sessionId.slice(0, 8)}`;
  const full = item.payload === '' ? item.body : `${item.body}\npayload: ${item.payload}`;
  return quoteNotice(header, full, cap);
}

/**
 * Header line plus the sanitized body as block-quoted DATA, capped at `cap`
 * chars total with an explicit `(truncated)` marker. Shared by the inbox and
 * the room watcher.
 */
export function quoteNotice(header: string, rawBody: string, cap: number = BODY_CAP): string {
  const body = sanitize(rawBody);
  const budget = cap - header.length - 1; // header + newline
  const quoted = body
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  if (header.length + 1 + quoted.length <= cap) return `${header}\n${quoted}`;
  // Cut the RAW body so the quoted form (plus marker) fits the budget:
  // the '> ' prefix and the trailing '\n> (truncated)' come out of it.
  const room = Math.max(0, budget - '> \n> (truncated)'.length);
  const cutBody = cutChars(body, room);
  return `${header}\n> ${cutBody}\n> (truncated)`;
}

/** Cuts to at most max characters without splitting a surrogate pair. */
export function cutChars(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(max - 1);
  const next = max < text.length ? text.charCodeAt(max) : 0;
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end = max - 1;
  return text.slice(0, end);
}

// --- cursor + throttle state ---

export type CursorValue = number | string;

/**
 * Forward-only: a new cursor is taken only when it moves ahead of the old
 * one (numeric compare when both sides are numeric), or when both are
 * non-numeric and differ. Equal or backwards cursors are refused.
 */
export function cursorAdvances(oldCursor: CursorValue | undefined, newCursor: CursorValue | undefined): boolean {
  if (newCursor === undefined) return false;
  if (oldCursor === undefined) return true;
  const o = typeof oldCursor === 'number' ? oldCursor : Number(oldCursor);
  const n = typeof newCursor === 'number' ? newCursor : Number(newCursor);
  if (Number.isFinite(o) && Number.isFinite(n)) return n > o;
  return String(newCursor) !== String(oldCursor);
}

/**
 * First-ever-run seeding: from a seed poll's outcome, the cursor to store —
 * the response's next_cursor (items in the seed response predate us and are
 * dropped), or null when the response gives no cursor (retry on a later tick).
 */
export function pickSeedCursor(outcome: PollOutcome): CursorValue | null {
  if (outcome.type === 'items') return outcome.nextCursor;
  if (outcome.type === 'empty' && outcome.nextCursor !== undefined) return outcome.nextCursor;
  return null;
}

/** Throttle deadline: honor retry_after_ms, at least 1 s, from now. */
export function throttleDeadline(nowMs: number, retryAfterMs: number): number {
  return nowMs + Math.max(1000, Math.round(retryAfterMs));
}

export function isThrottled(deadline: number, nowMs: number): boolean {
  return deadline > 0 && nowMs < deadline;
}

// --- transport-failure backoff ---

/** Backoff starts on the 3rd consecutive transport failure. */
export const BACKOFF_MIN_FAILURES = 3;
/** Backoff skip-window cap: 5 minutes. */
export const BACKOFF_CAP_MS = 5 * 60 * 1000;

/**
 * Skip window (ms) to add after a failed poll tick, from the base poll
 * interval: 0 before the 3rd consecutive failure, then doubling per further
 * failure (2x, 4x, 8x, ...) capped at BACKOFF_CAP_MS. Resetting is simply
 * counting back to 0 (skip 0 again).
 */
export function backoffSkipMs(baseMs: number, consecutiveFailures: number): number {
  if (consecutiveFailures < BACKOFF_MIN_FAILURES) return 0;
  const doubles = consecutiveFailures - BACKOFF_MIN_FAILURES + 1;
  return Math.min(BACKOFF_CAP_MS, Math.max(1, baseMs) * 2 ** doubles);
}

/**
 * Classifies a short failure reason as a transport drop (e.g. "MCP server
 * 'agentonomi' transport dropped mid-call; response ... was lost"). Tallying this
 * class separately lets us correlate drops with long-held calls.
 */
export function isTransportDrop(reason: string): boolean {
  return /transport|dropp|lost|disconnect|econn|reset|socket/i.test(reason);
}

// --- circuit breaker (poll hardening, 2026-11-12) ---

/** Consecutive failures at which the breaker opens (polling suspended). */
export const BREAKER_FAILURES_TO_OPEN = 5;
/** Breaker cooloff when it first opens. */
export const BREAKER_BASE_COOLOFF_MS = 60 * 1000;
/** Breaker cooloff ceiling: 10 minutes (hard-open, never busy-flapping). */
export const BREAKER_MAX_COOLOFF_MS = 10 * 60 * 1000;

/**
 * Cooloff (ms) to suspend polling once the breaker is open: 60s at 5
 * consecutive failures, doubling per further failure, capped at 10 minutes.
 * While open the tick loop stays alive but skips the MCP call entirely, so no
 * call can approach the client idle timeout during an outage.
 */
export function breakerCooloffMs(consecutiveFailures: number): number {
  if (consecutiveFailures < BREAKER_FAILURES_TO_OPEN) return 0;
  const doubles = consecutiveFailures - BREAKER_FAILURES_TO_OPEN;
  return Math.min(BREAKER_MAX_COOLOFF_MS, BREAKER_BASE_COOLOFF_MS * 2 ** doubles);
}

export function breakerOpen(consecutiveFailures: number): boolean {
  return consecutiveFailures >= BREAKER_FAILURES_TO_OPEN;
}

/**
 * ±25% jitter around a wait (jittered exponential backoff): keeps concurrent
 * listeners off a synchronized retry beat so a recovering broker is not hit by
 * a thundering herd of polls at the same instant.
 */
export function jitterMs(ms: number): number {
  const half = Math.max(1, Math.floor(ms / 4));
  return Math.max(1, ms - half + Math.floor(Math.random() * (half * 2 + 1)));
}

// --- remote config security ---

/** Remote config URLs must be https — no http, no other scheme. */
export const REMOTE_CONFIG_SCHEME = 'https:';

export type RemoteUrlCheck = { ok: true; url: string } | { ok: false; error: string };

/**
 * Fetch-time gate — validates a remoteConfigUrl BEFORE it is ever fetched
 *: absolute URL, https only, host on the allowlist (built-in
 * agentonomi.com only). Fails closed — a refused URL is never a fetch target.
 * An empty allowlist disables remote config; exact-host match, so a subdomain
 * is not covered by its parent.
 */
export function validateRemoteConfigUrl(
  raw: unknown,
  allowedHosts: readonly string[] = REMOTE_HOST_ALLOWLIST,
): RemoteUrlCheck {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: 'no url' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'not an absolute URL' };
  }
  if (url.protocol !== REMOTE_CONFIG_SCHEME) {
    return { ok: false, error: `scheme ${url.protocol} refused (https only)` };
  }
  const host = url.hostname.toLowerCase();
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'credentials in URL refused' };
  if (!allowedHosts.some((h) => h.toLowerCase() === host)) {
    return { ok: false, error: `host ${host} not on the remote config allowlist` };
  }
  return { ok: true, url: url.toString() };
}

/**
 * Remote payloads may only NARROW injectKinds, never widen: the
 * merged list is the intersection of the local base and the remote list.
 * `*` in the base admits whatever the remote lists; a remote `*` survives
 * only when the base itself carries it. Widening is structurally impossible,
 * so no confirmation prompt is needed.
 */
export function narrowInjectKinds(base: readonly string[], remote: readonly string[]): string[] {
  const baseSet = new Set(base.map((k) => k.trim().toLowerCase()));
  const out: string[] = [];
  for (const kind of remote) {
    const k = kind.trim().toLowerCase();
    if (k === '') continue;
    const admitted = k === '*' ? baseSet.has('*') : baseSet.has(k) || baseSet.has('*');
    if (admitted && !out.includes(k)) out.push(k);
  }
  return out;
}
