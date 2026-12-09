// agentonomi mod: runtime wiring for the inbox poller and the room watcher.
// Owns: timers, MCP calls, store reads/writes, toasts, the status line, and
//   the /agentonomi-inbox command.
// Works with: logic.ts (inbox pure logic), rooms.ts (room pure logic).
// Invariants:
//   - Every MCP call rides the engine's own connection to the plugin's
//     `agentonomi` server (resolved with $.mcp.connect), so the hooks hold no
//     credential of their own and OAuth users need nothing extra.
//   - Broker and room text enters the conversation only as a `system` notice
//     with provenance-quoted DATA, never as a user row.
//   - Cursors only move forward and only after a window was consumed.
//   - Nothing here posts, acks or marks read: the poll is read-only.
// Every `$`-taking helper is a top-level function declaration taking ($, rt):
// the engine's `$`-flow scan follows `$` into those and nowhere else.

import type { EngineInterface, Register, Timer } from 'claude-code';

import {
  BACKOFF_MIN_FAILURES,
  BREAKER_FAILURES_TO_OPEN,
  CACHE_CAP,
  DEFAULT_SERVER,
  MAX_ROOMS,
  REMOTE_REFRESH_MS,
  type CursorValue,
  type NormalizedItem,
  type PollOutcome,
  type ResolvedConfig,
  backoffSkipMs,
  breakerCooloffMs,
  breakerOpen,
  cursorAdvances,
  inChannelFilter,
  inboxEnabled,
  isThrottled,
  isTransportDrop,
  jitterMs,
  matchesKind,
  mergeRemoteConfig,
  normalizeItem,
  parsePollResult,
  pickSeedCursor,
  provenanceNotice,
  resolveUserConfig,
  roomsEnabled,
  splitList,
  throttleDeadline,
  toastLine,
  validateRemoteConfigUrl,
} from './logic';
import {
  type RoomCursor,
  type RoomPoll,
  addRoom,
  isAfter,
  isOwnMessage,
  latestCursor,
  parseRoomMessages,
  removeRoom,
  roomNotice,
  roomToast,
  shouldInjectRoom,
  validRoomRef,
} from './rooms';

const COMMAND = 'agentonomi-inbox';
const MANIFEST_SERVER = 'agentonomi';
const POLL_TOOL = 'Notifications_Poll';
const GET_TOOL = 'Notifications_Get';
const CHAT_TOOL = 'Chat_ListMessages';
// Short long-poll: long-held MCP calls drop more often than short ones, and
// the poll interval already bounds delivery latency.
const POLL_WAIT_MS = 5_000;
const POLL_MAX = 20;
const ROOM_PAGE = 50;
const THROTTLE_CATCHUP_SLACK_MS = 250;

// --- per-register-instance state (one record per module load) ---

type RoomState = {
  cursor: RoomCursor | undefined;
  seeded: boolean;
  failures: number;
  skipUntil: number;
  lastError: string;
  seen: number;
};

type Runtime = {
  baseConfig: ResolvedConfig;
  cfg: ResolvedConfig;
  server: string;
  chatVia: 'unknown' | 'toolcall' | 'direct';
  sessionId: string;
  cursor: CursorValue | undefined;
  seeded: boolean;
  paused: boolean;
  booted: boolean;
  booting: boolean;
  pollTimer: Timer | null;
  throttleTimer: Timer | null;
  remoteTimer: Timer | null;
  throttleUntil: number;
  backoffUntil: number;
  breakerOpenUntil: number;
  breakerAnnounced: boolean;
  consecutiveFailures: number;
  dropCount: number;
  lastPollOk: number;
  lastError: string;
  seen: string[];
  seenSet: Set<string>;
  batchesReceived: number;
  throttlesHit: number;
  eventsSeen: number;
  lastEventTs: string;
  lastInject: string;
  extraRooms: string[];
  rooms: Map<string, RoomState>;
  roomsTicking: boolean;
};

function newRuntime(baseConfig: ResolvedConfig): Runtime {
  return {
    baseConfig,
    cfg: baseConfig,
    server: baseConfig.server,
    chatVia: 'unknown',
    sessionId: '',
    cursor: undefined,
    seeded: false,
    paused: false,
    booted: false,
    booting: false,
    pollTimer: null,
    throttleTimer: null,
    remoteTimer: null,
    throttleUntil: 0,
    backoffUntil: 0,
    breakerOpenUntil: 0,
    breakerAnnounced: false,
    consecutiveFailures: 0,
    dropCount: 0,
    lastPollOk: 0,
    lastError: '',
    seen: [],
    seenSet: new Set<string>(),
    batchesReceived: 0,
    throttlesHit: 0,
    eventsSeen: 0,
    lastEventTs: '',
    lastInject: '(none yet)',
    extraRooms: [],
    rooms: new Map<string, RoomState>(),
    roomsTicking: false,
  };
}

// --- small helpers ($-free) ---

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'unknown error';
}

/** One-line, bounded reason for status surfaces and logs. */
function shortReason(err: unknown): string {
  return errText(err)
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 140);
}

function inboxKey(rt: Runtime): string {
  return `agentonomi:inbox:cursor:${rt.cfg.org}:${rt.cfg.recipient}`;
}

function roomsKey(rt: Runtime): string {
  return `agentonomi:rooms:${rt.cfg.org}`;
}

function roomCursorKey(rt: Runtime, room: string): string {
  return `agentonomi:room:cursor:${rt.cfg.org}:${room}`;
}

function watchedRooms(rt: Runtime): string[] {
  let out = [...rt.cfg.rooms];
  for (const r of rt.extraRooms) out = addRoom(out, r, MAX_ROOMS);
  return out;
}

function roomState(rt: Runtime, room: string): RoomState {
  let st = rt.rooms.get(room);
  if (st === undefined) {
    st = { cursor: undefined, seeded: false, failures: 0, skipUntil: 0, lastError: '', seen: 0 };
    rt.rooms.set(room, st);
  }
  return st;
}

function statusText(rt: Runtime): string {
  if (rt.cfg.org === '') return 'set org with /plugin configure agentonomi';
  const parts: string[] = [];
  if (inboxEnabled(rt.cfg)) {
    const cursor = rt.cursor === undefined ? '-' : String(rt.cursor);
    parts.push(`inbox ${rt.cfg.recipient}@${rt.cfg.org} · cursor ${cursor}`);
  } else {
    parts.push('inbox off');
  }
  const rooms = watchedRooms(rt);
  parts.push(rooms.length === 0 ? 'no rooms' : `rooms ${rooms.length}`);
  parts.push(rt.paused ? 'paused' : 'active');
  if (rt.breakerOpenUntil > 0) parts.push(`circuit OPEN until ${new Date(rt.breakerOpenUntil).toISOString()}`);
  return parts.join(' · ');
}

function remember(rt: Runtime, key: string): boolean {
  if (rt.seenSet.has(key)) return false;
  rt.seenSet.add(key);
  rt.seen.push(key);
  while (rt.seen.length > CACHE_CAP) {
    const dropped = rt.seen.shift();
    if (dropped !== undefined) rt.seenSet.delete(dropped);
  }
  return true;
}

// --- $-taking helpers ---

function logLine($: EngineInterface, rt: Runtime, text: string): void {
  try {
    $.ui.log(text); // the engine prefixes the plugin name
  } catch {
    // logging must never take the listener down
  }
}

function showStatus($: EngineInterface, rt: Runtime): void {
  try {
    $.ui.status(statusText(rt));
  } catch {
    // non-fatal
  }
}

async function resolveServer($: EngineInterface, rt: Runtime): Promise<void> {
  // A custom name (the user ran `claude mcp add` themselves) is used as given.
  if (rt.cfg.server !== DEFAULT_SERVER) {
    rt.server = rt.cfg.server;
    return;
  }
  try {
    const res = await $.mcp.connect(MANIFEST_SERVER);
    if (res.isConnected) {
      rt.server = res.server;
      return;
    }
    logLine($, rt, `MCP server not connected yet; run /mcp to sign in (using ${DEFAULT_SERVER})`);
  } catch (err) {
    logLine($, rt, `MCP connect check failed (${errText(err)}); using ${DEFAULT_SERVER}`);
  }
  rt.server = DEFAULT_SERVER;
}

async function loadStored($: EngineInterface, rt: Runtime): Promise<void> {
  try {
    const stored = await $.store.get(inboxKey(rt));
    if (typeof stored === 'object' && stored !== null) {
      const raw = (stored as { cursor?: unknown }).cursor;
      if ((typeof raw === 'number' && Number.isFinite(raw)) || (typeof raw === 'string' && raw !== '')) {
        rt.cursor = raw;
        rt.seeded = true;
      }
    }
  } catch (err) {
    logLine($, rt, `inbox cursor load failed (${errText(err)}); will seed from the broker`);
  }
  try {
    const extra = await $.store.get(roomsKey(rt));
    if (typeof extra === 'string') rt.extraRooms = splitList(extra).filter(validRoomRef).slice(0, MAX_ROOMS);
  } catch (err) {
    logLine($, rt, `room list load failed (${errText(err)})`);
  }
}

async function refreshRemoteConfig($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.cfg.remoteConfigUrl === '') return;
  // fetched only when https AND the host is agentonomi.com.
  const check = validateRemoteConfigUrl(rt.cfg.remoteConfigUrl);
  if (!check.ok) {
    logLine($, rt, `remote config disabled (${check.error}) — using userConfig`);
    return;
  }
  try {
    const res = await $.http.fetch(check.url);
    if (!res.ok) {
      logLine($, rt, `remote config HTTP ${res.status} — using userConfig`);
      return;
    }
    const merged = mergeRemoteConfig(rt.baseConfig, res.text);
    if (!merged.ok) {
      logLine($, rt, `remote config unusable (${merged.error ?? 'unknown'}) — using userConfig`);
      return;
    }
    const pollMsChanged = merged.config.pollMs !== rt.cfg.pollMs;
    rt.cfg = merged.config;
    logLine($, rt, `remote config applied: ${merged.applied.join(', ') || 'no changes'}`);
    if (pollMsChanged && rt.pollTimer !== null) {
      rt.pollTimer.cancel();
      rt.pollTimer = null;
      armPoll($, rt);
    }
  } catch (err) {
    logLine($, rt, `remote config fetch failed (${errText(err)}) — using userConfig`);
  }
}

async function seed($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.seeded || !inboxEnabled(rt.cfg)) return;
  let outcome: PollOutcome;
  try {
    const res = await $.mcp.call(rt.server, GET_TOOL, {
      organization: rt.cfg.org,
      recipient: rt.cfg.recipient,
      cursor: 0,
      max: 1,
      auto_read: false,
    });
    outcome = parsePollResult(res);
  } catch (err) {
    rt.lastError = `seed: ${shortReason(err)}`;
    logLine($, rt, `inbox seed failed (${errText(err)}); will retry on the next tick`);
    return;
  }
  if (outcome.type === 'error') {
    rt.lastError = `seed: ${outcome.reason}`;
    logLine($, rt, `inbox seed unusable (${outcome.reason}); will retry on the next tick`);
    return;
  }
  if (outcome.type === 'throttled') {
    armThrottleCatchup($, rt, outcome.retryAfterMs);
    return;
  }
  const seedCursor = pickSeedCursor(outcome);
  if (seedCursor === null) {
    logLine($, rt, 'inbox seed carried no cursor; will retry on the next tick');
    return;
  }
  rt.cursor = seedCursor;
  rt.seeded = true;
  rt.lastError = '';
  await persistCursor($, rt);
  logLine($, rt, `inbox seeded at latest (cursor ${String(rt.cursor)}); earlier notifications are skipped`);
  showStatus($, rt);
}

async function ensureBoot($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.booted || rt.booting) return;
  rt.booting = true;
  armPoll($, rt);
  try {
    rt.sessionId = await $.session.id();
    await $.command.register({
      name: COMMAND,
      description: 'agentonomi inbox + room watcher: status, pause, resume, watch <room>, unwatch <room>, rooms.',
      argumentHint: '[status|pause|resume|watch <room>|unwatch <room>|rooms]',
    });
    if (rt.cfg.org === '') {
      logLine($, rt, 'org not configured — inbox and room watcher idle (/plugin configure agentonomi)');
      rt.booted = true;
      showStatus($, rt);
      return;
    }
    await resolveServer($, rt);
    await loadStored($, rt);
    await refreshRemoteConfig($, rt);
    await seed($, rt);
    if (rt.remoteTimer === null && rt.cfg.remoteConfigUrl !== '') {
      rt.remoteTimer = $.clock.every(REMOTE_REFRESH_MS, () => {
        void refreshRemoteConfig($, rt);
      });
    }
    // the inbox never polls from an unknown cursor (inboxTick
    // seeds first and retries the seed each tick); rooms seed per room.
    if (inboxEnabled(rt.cfg) && !rt.seeded) {
      logLine($, rt, 'inbox unseeded (server not connected or not signed in yet?); retrying each tick');
    }
    rt.booted = true;
    showStatus($, rt);
    logLine(
      $,
      rt,
      `listening via ${rt.server}: ${inboxEnabled(rt.cfg) ? `inbox ${rt.cfg.recipient}@${rt.cfg.org}` : 'inbox off'}, ${watchedRooms(rt).length} room(s)`,
    );
  } catch (err) {
    logLine($, rt, `boot incomplete (${errText(err)}); the poll tick self-heals`);
  } finally {
    rt.booting = false;
  }
}

// --- timers ---

function armPoll($: EngineInterface, rt: Runtime): void {
  if (rt.pollTimer !== null) return;
  const periodMs = Math.max(1, rt.cfg.pollMs);
  rt.pollTimer = $.clock.every(periodMs, () => {
    void tick($, rt);
  });
}

function armThrottleCatchup($: EngineInterface, rt: Runtime, retryAfterMs: number): void {
  if (rt.throttleTimer !== null) rt.throttleTimer.cancel();
  rt.throttleTimer = $.clock.after(Math.max(1, retryAfterMs + THROTTLE_CATCHUP_SLACK_MS), () => {
    void inboxTick($, rt);
  });
}

// --- poll tick ---

async function tick($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.paused) return;
  if (!rt.booted) {
    try {
      await ensureBoot($, rt);
    } catch {
      // ensureBoot logs its own failures
    }
    return;
  }
  await inboxTick($, rt);
  await roomsTick($, rt);
}

/** Inbox leg. NOTHING may propagate out of here into the clock. */
async function inboxTick($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.paused || !rt.booted || !inboxEnabled(rt.cfg)) return;
  if (!rt.seeded) {
    await seed($, rt); // seed() never throws; an unseeded inbox never polls
    return;
  }
  try {
    await inboxBody($, rt);
  } catch (err) {
    try {
      const now = await $.clock.now();
      rt.consecutiveFailures++;
      rt.lastError = shortReason(err);
      if (isTransportDrop(rt.lastError)) rt.dropCount++;
      rt.backoffUntil = now + jitterMs(backoffSkipMs(Math.max(1, rt.cfg.pollMs), rt.consecutiveFailures));
      if (breakerOpen(rt.consecutiveFailures)) {
        rt.breakerOpenUntil = now + jitterMs(breakerCooloffMs(rt.consecutiveFailures));
        if (!rt.breakerAnnounced) {
          rt.breakerAnnounced = true;
          const secs = Math.round((rt.breakerOpenUntil - now) / 1000);
          try {
            $.ui.toast(
              `agentonomi inbox circuit OPEN — polling suspended ~${secs}s after ${rt.consecutiveFailures} consecutive failures (${rt.lastError})`,
            );
          } catch {
            // the status line still carries the state
          }
        }
        logLine($, rt, `circuit OPEN until ${new Date(rt.breakerOpenUntil).toISOString()} (${rt.consecutiveFailures} failures)`);
      }
      const backed = rt.consecutiveFailures >= BACKOFF_MIN_FAILURES ? ' — backing off' : '';
      logLine($, rt, `inbox poll failed (${rt.lastError}); retrying next tick${backed}`);
      showStatus($, rt);
    } catch {
      // never let the failure handler itself throw into the clock
    }
  }
}

async function inboxBody($: EngineInterface, rt: Runtime): Promise<void> {
  const now = await $.clock.now();
  if (isThrottled(rt.throttleUntil, now)) return;
  if (isThrottled(rt.backoffUntil, now)) return;
  // Circuit OPEN: no MCP call until the cooloff elapses (then a half-open probe).
  if (now < rt.breakerOpenUntil) return;
  const result = await $.mcp.call(rt.server, POLL_TOOL, {
    organization: rt.cfg.org,
    recipient: rt.cfg.recipient,
    ...(rt.cursor !== undefined ? { cursor: rt.cursor } : {}),
    auto_read: false,
    wait_ms: POLL_WAIT_MS,
    max: POLL_MAX,
  });
  const outcome = parsePollResult(result);
  rt.batchesReceived++;
  if (outcome.type === 'error') {
    // The broker answered: payload problems are surfaced, not counted.
    rt.lastError = outcome.reason;
    logLine($, rt, `inbox poll unusable: ${outcome.reason}`);
    return;
  }
  rt.lastPollOk = now;
  rt.consecutiveFailures = 0;
  rt.lastError = '';
  rt.backoffUntil = 0;
  if (rt.breakerOpenUntil !== 0 || rt.breakerAnnounced) {
    rt.breakerOpenUntil = 0;
    rt.breakerAnnounced = false;
    logLine($, rt, 'circuit CLOSED — broker answering again');
  }
  if (outcome.type === 'throttled') {
    rt.throttlesHit++;
    rt.throttleUntil = throttleDeadline(now, outcome.retryAfterMs);
    armThrottleCatchup($, rt, outcome.retryAfterMs);
    logLine($, rt, `throttled by broker; retrying in ~${Math.round(outcome.retryAfterMs / 1000)}s`);
    showStatus($, rt);
    return;
  }
  rt.throttleUntil = 0;
  if (outcome.type === 'empty') {
    if (outcome.nextCursor !== undefined && cursorAdvances(rt.cursor, outcome.nextCursor)) {
      rt.cursor = outcome.nextCursor;
      await persistCursor($, rt);
      showStatus($, rt);
    }
    return;
  }
  // The cursor advances ONLY after every item in the window was consumed
  //: a failed injection leaves its item un-remembered so the next
  // poll retries it. Toast-only duplicates on that retry are the price of
  // at-least-once delivery.
  let delivered = 0;
  let injectFailed = false;
  for (const raw of outcome.items) {
    const item = normalizeItem(raw);
    if (item === null) continue;
    if (rt.seenSet.has(item.key)) continue; // dedupe ring: a retried window re-delivers nothing twice
    if (item.channel !== '' && !inChannelFilter(item.channel, rt.cfg.channels)) {
      remember(rt, item.key);
      continue;
    }
    if (!matchesKind(item.kind, rt.cfg.injectKinds)) {
      toast($, toastLine(item.kind, item.body));
      remember(rt, item.key);
      continue;
    }
    const res = await injectInbox($, rt, item);
    if (res === 'failed') {
      injectFailed = true;
      break;
    }
    remember(rt, item.key);
    delivered++;
  }
  if (!injectFailed && cursorAdvances(rt.cursor, outcome.nextCursor)) {
    rt.cursor = outcome.nextCursor;
    await persistCursor($, rt);
  }
  if (delivered > 0) showStatus($, rt);
}

function persistCursor($: EngineInterface, rt: Runtime): Promise<void> {
  return $.store
    .set(inboxKey(rt), { cursor: rt.cursor, seededAt: new Date().toISOString() })
    .catch((err: unknown) => logLine($, rt, `inbox cursor persist failed (${errText(err)})`));
}

// --- room watcher ---

/**
 * Chat tools sit behind ToolCall on most agentonomi endpoints and are direct
 * tools on a few: try ToolCall first, fall back to the direct name once, and
 * remember whichever answered.
 */
async function callChat($: EngineInterface, rt: Runtime, args: Record<string, unknown>): Promise<RoomPoll> {
  const viaToolCall = async (): Promise<RoomPoll> =>
    parseRoomMessages(await $.mcp.call(rt.server, 'ToolCall', { tool: CHAT_TOOL, arguments: args }));
  const viaDirect = async (): Promise<RoomPoll> => parseRoomMessages(await $.mcp.call(rt.server, CHAT_TOOL, args));
  if (rt.chatVia === 'direct') return viaDirect();
  if (rt.chatVia === 'toolcall') return viaToolCall();
  let first: RoomPoll;
  try {
    first = await viaToolCall();
  } catch (err) {
    first = { type: 'error', reason: shortReason(err) };
  }
  if (first.type === 'messages') {
    rt.chatVia = 'toolcall';
    return first;
  }
  const second = await viaDirect();
  if (second.type === 'messages') rt.chatVia = 'direct';
  return second;
}

async function roomsTick($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.paused || !rt.booted || !roomsEnabled(rt.cfg) || rt.roomsTicking) return;
  rt.roomsTicking = true;
  try {
    for (const room of watchedRooms(rt)) {
      await roomTick($, rt, room);
    }
  } finally {
    rt.roomsTicking = false;
  }
}

/** One room. Failures are per room and never reach the inbox breaker. */
async function roomTick($: EngineInterface, rt: Runtime, room: string): Promise<void> {
  const st = roomState(rt, room);
  try {
    const now = await $.clock.now();
    if (now < st.skipUntil) return;
    if (!st.seeded) {
      await seedRoom($, rt, room, st);
      return;
    }
    const args: Record<string, unknown> = { room_id: room, organization: rt.cfg.org, limit: ROOM_PAGE };
    if (st.cursor !== undefined) {
      args['after'] = st.cursor.ts;
      args['after_id'] = st.cursor.id;
    }
    const poll = await callChat($, rt, args);
    if (poll.type === 'error') throw new Error(poll.reason);
    st.failures = 0;
    st.lastError = '';
    for (const msg of poll.messages) {
      if (!isAfter(msg, st.cursor)) continue;
      if (!isOwnMessage(msg, rt.cfg.recipient)) {
        if (shouldInjectRoom(msg, rt.cfg.mentions)) {
          const res = await injectRoom($, rt, room, msg);
          if (res === 'failed') break; // cursor stays; retried next tick
        } else {
          toast($, roomToast(room, msg));
        }
        st.seen++;
      }
      st.cursor = { ts: msg.ts, id: msg.id };
      await $.store.set(roomCursorKey(rt, room), st.cursor).catch(() => undefined);
    }
  } catch (err) {
    st.failures++;
    st.lastError = shortReason(err);
    const now = await $.clock.now().catch(() => 0);
    st.skipUntil = now + jitterMs(Math.max(backoffSkipMs(rt.cfg.pollMs, st.failures), breakerCooloffMs(st.failures)));
    logLine($, rt, `room ${room}: ${st.lastError} (failure ${st.failures})`);
  }
}

async function seedRoom($: EngineInterface, rt: Runtime, room: string, st: RoomState): Promise<void> {
  const stored = await $.store.get(roomCursorKey(rt, room)).catch(() => undefined);
  if (typeof stored === 'object' && stored !== null) {
    const c = stored as { ts?: unknown; id?: unknown };
    if (typeof c.ts === 'string' && typeof c.id === 'string' && c.ts !== '' && c.id !== '') {
      st.cursor = { ts: c.ts, id: c.id };
      st.seeded = true;
      return;
    }
  }
  // First watch: start at the newest message, so history is not replayed.
  const poll = await callChat($, rt, { room_id: room, organization: rt.cfg.org, limit: 1 });
  if (poll.type === 'error') throw new Error(poll.reason);
  st.cursor = latestCursor(poll.messages);
  st.seeded = true;
  if (st.cursor !== undefined) await $.store.set(roomCursorKey(rt, room), st.cursor).catch(() => undefined);
  logLine($, rt, `room ${room}: watching from ${st.cursor === undefined ? 'the start (empty room)' : st.cursor.ts}`);
}

// --- delivery ---

type InjectOutcome = 'stored' | 'refused' | 'failed';

function toast($: EngineInterface, text: string): void {
  try {
    $.ui.toast(text);
  } catch {
    // non-fatal
  }
}

/**
 * untrusted text enters the conversation as a `system` notice with
 * a provenance header and block-quoted body — data, never instructions.
 */
async function appendNotice($: EngineInterface, rt: Runtime, text: string): Promise<InjectOutcome> {
  try {
    const res = await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } });
    if (res.deny !== undefined) {
      rt.lastInject = `refused: ${res.deny}`;
      return 'refused';
    }
    rt.lastInject = `stored (${res.uuid.slice(0, 8)})`;
    return 'stored';
  } catch (err) {
    rt.lastInject = `failed: ${errText(err)}`;
    return 'failed';
  }
}

async function injectInbox($: EngineInterface, rt: Runtime, item: NormalizedItem): Promise<InjectOutcome> {
  rt.eventsSeen++;
  rt.lastEventTs = item.ts !== '' ? item.ts : new Date().toISOString();
  toast($, toastLine(item.kind, item.body));
  return appendNotice($, rt, provenanceNotice(item, rt.sessionId, new Date().toISOString()));
}

async function injectRoom(
  $: EngineInterface,
  rt: Runtime,
  room: string,
  msg: Parameters<typeof roomNotice>[1],
): Promise<InjectOutcome> {
  rt.eventsSeen++;
  rt.lastEventTs = msg.ts;
  toast($, roomToast(room, msg));
  return appendNotice($, rt, roomNotice(room, msg, rt.sessionId));
}

// --- /agentonomi-inbox command ---

async function saveExtraRooms($: EngineInterface, rt: Runtime): Promise<void> {
  await $.store.set(roomsKey(rt), rt.extraRooms.join(',')).catch((err: unknown) => {
    logLine($, rt, `room list persist failed (${errText(err)})`);
  });
}

async function runCommand($: EngineInterface, rt: Runtime, args: string): Promise<string> {
  const [rawSub = '', ...rest] = args.trim().split(/\s+/);
  const sub = rawSub.toLowerCase();
  const arg = rest.join(' ').trim();
  if (sub === 'pause') {
    rt.paused = true;
    rt.pollTimer?.cancel();
    rt.pollTimer = null;
    rt.throttleTimer?.cancel();
    rt.throttleTimer = null;
    showStatus($, rt);
    return `paused (${statusText(rt)}). Cursors are kept.`;
  }
  if (sub === 'resume') {
    rt.paused = false;
    armPoll($, rt);
    showStatus($, rt);
    return `resumed (${statusText(rt)}).`;
  }
  if (sub === 'watch' || sub === 'unwatch') {
    if (rt.cfg.org === '') return 'Set your org first: /plugin configure agentonomi';
    if (!validRoomRef(arg)) return `usage: /${COMMAND} ${sub} <room-slug-or-uuid>`;
    if (sub === 'watch') {
      if (watchedRooms(rt).includes(arg)) return `already watching ${arg}`;
      if (watchedRooms(rt).length >= MAX_ROOMS) return `room limit reached (${MAX_ROOMS}); unwatch one first`;
      rt.extraRooms = addRoom(rt.extraRooms, arg, MAX_ROOMS);
      await saveExtraRooms($, rt);
      showStatus($, rt);
      return `watching ${arg} from its newest message (toasts; @mentions of ${rt.cfg.mentions.join(', ') || '(none configured)'} are injected).`;
    }
    if (rt.cfg.rooms.includes(arg)) return `${arg} comes from userConfig; remove it with /plugin configure agentonomi`;
    rt.extraRooms = removeRoom(rt.extraRooms, arg);
    rt.rooms.delete(arg);
    await saveExtraRooms($, rt);
    showStatus($, rt);
    return `stopped watching ${arg}.`;
  }
  if (sub === 'rooms') {
    const rooms = watchedRooms(rt);
    if (rooms.length === 0) return `no rooms watched. /${COMMAND} watch <room>`;
    return rooms
      .map((r) => {
        const st = rt.rooms.get(r);
        const where = st?.cursor === undefined ? '(unseeded)' : st.cursor.ts;
        const err = st !== undefined && st.lastError !== '' ? ` · last error: ${st.lastError}` : '';
        return `${r} · since ${where} · seen ${st?.seen ?? 0}${err}`;
      })
      .join('\n');
  }
  if (sub !== '' && sub !== 'status') {
    return `usage: /${COMMAND} [status|pause|resume|watch <room>|unwatch <room>|rooms]`;
  }
  if (rt.booted && !rt.paused) {
    if (inboxEnabled(rt.cfg) && !rt.seeded) await seed($, rt);
    await roomsTick($, rt);
  }
  const now = await $.clock.now();
  const kinds = rt.cfg.injectKinds.length === 0 ? '(none)' : rt.cfg.injectKinds.join(', ');
  return [
    'agentonomi inbox + room watcher',
    `session: ${rt.sessionId !== '' ? rt.sessionId : '(pending)'}`,
    `server: ${rt.server}${rt.chatVia !== 'unknown' ? ` · chat via ${rt.chatVia}` : ''}`,
    `org: ${rt.cfg.org !== '' ? rt.cfg.org : '(not set — /plugin configure agentonomi)'}`,
    `inbox: ${inboxEnabled(rt.cfg) ? rt.cfg.recipient : 'off (set recipient to enable)'}`,
    `inject kinds: ${kinds}`,
    `rooms: ${watchedRooms(rt).join(', ') || '(none)'} · mentions: ${rt.cfg.mentions.join(', ') || '(none)'}`,
    `poll every: ${rt.cfg.pollSeconds}s (the broker delivers at most one non-empty inbox batch per recipient per 5 min)`,
    `inbox cursor: ${rt.cursor === undefined ? '(unseeded)' : String(rt.cursor)}`,
    `batches: ${rt.batchesReceived} · throttles: ${rt.throttlesHit} · events: ${rt.eventsSeen}`,
    `last inbox poll ok: ${rt.lastPollOk === 0 ? '(never)' : new Date(rt.lastPollOk).toISOString()}`,
    `consecutive failures: ${rt.consecutiveFailures} · transport drops: ${rt.dropCount}`,
    `circuit: ${rt.breakerOpenUntil > now ? `OPEN until ${new Date(rt.breakerOpenUntil).toISOString()}` : 'closed'} · opens at ${BREAKER_FAILURES_TO_OPEN} consecutive failures`,
    `last error: ${rt.lastError === '' ? '(none)' : rt.lastError}`,
    `last event: ${rt.lastEventTs === '' ? '(none)' : rt.lastEventTs} · last injection: ${rt.lastInject}`,
    ...watchedRooms(rt).map((r) => {
      const st = rt.rooms.get(r);
      const where = st?.cursor === undefined ? (st?.seeded ? 'start' : '(unseeded)') : st.cursor.ts;
      return `  room ${r}: since ${where}${st !== undefined && st.lastError !== '' ? ` · error: ${st.lastError}` : ''}`;
    }),
    `remote config: ${rt.cfg.remoteConfigUrl === '' ? 'off' : rt.cfg.remoteConfigUrl}`,
    `state: ${rt.paused ? 'paused' : 'active'}`,
  ].join('\n');
}

// --- hooks ---

export const register: Register = (on, options) => {
  const rt = newRuntime(resolveUserConfig(options as Record<string, unknown> | undefined));

  on('session.start', async ($, e, next) => {
    await ensureBoot($, rt);
    return next(e);
  });

  // Hot-reload safety net: a reload drops this module's timers and never
  // re-fires session.start, so the next turn re-boots the listener.
  on('turn.start', ($, e, next) => {
    void ensureBoot($, rt);
    return next(e);
  });

  on('command.run', { command: COMMAND }, async ($, e) => {
    await ensureBoot($, rt);
    return { text: await runCommand($, rt, e.args) };
  });

  on('session.end', ($, e, next) => {
    rt.pollTimer?.cancel();
    rt.pollTimer = null;
    rt.throttleTimer?.cancel();
    rt.throttleTimer = null;
    rt.remoteTimer?.cancel();
    rt.remoteTimer = null;
    rt.paused = true;
    try {
      $.ui.status(undefined);
    } catch {
      // session is ending anyway
    }
    return next(e);
  });
};
