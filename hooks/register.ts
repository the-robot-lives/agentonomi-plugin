// agentonomi mod: runtime wiring for the inbox poller, tobor-hub v2.1 event
// bridge, AGENTK-411 spool writer, and room watcher.
// Owns: timers, MCP calls, tobor-hub Unix-socket HTTP calls, model tool
//   registration, store reads/writes, toasts, the status line, and the
//   /agentonomi-inbox command.
// Works with: logic.ts (inbox + hub pure logic), rooms.ts (room pure logic).
// Invariants:
//   - Every MCP call rides the engine's own connection to the plugin's
//     `agentonomi` server (resolved with $.mcp.connect), so the hooks hold no
//     credential of their own and OAuth users need nothing extra.
//   - Legacy MCP broker and room text enters the conversation only as a
//     `system` notice with provenance-quoted DATA, never as a user row.
//   - tobor-hub v2.1 accepts external origins only (`tobor-provider` |
//     `external-provider`; rejects `local-peer`), enforces `v === 2`, routes
//     critical/vip/high wakes via `$.prompt.submit` and normal/low passively
//     via `$.session.append({ type: 'user' })`, and falls back to legacy
//     Notifications_Poll after 3 consecutive failures in `transport: "auto"`.
//   - Cursors only move forward and only after a window was consumed.
// Every `$`-taking helper is a top-level function declaration taking ($, rt):
// the engine's `$`-flow scan follows `$` into those and nowhere else.

import type { EngineInterface, Register, Timer } from 'claude-code';

import {
  BACKOFF_MIN_FAILURES,
  BREAKER_FAILURES_TO_OPEN,
  CACHE_CAP,
  DEFAULT_SERVER,
  HISTORY_SKEW_MS,
  HUB_FALLBACK_FAILURES,
  HUB_POLL_MAX_CHARS,
  HUB_POLL_MS,
  HUB_WAIT_MS,
  INBOX_POLL_SECONDS,
  MAX_AWAY_MINUTES,
  MAX_MUTE_MINUTES,
  MAX_ROOMS,
  MIN_AWAY_MINUTES,
  MIN_MUTE_MINUTES,
  POLL_MAX,
  REMOTE_CONFIG_MAX_CHARS,
  REMOTE_REFRESH_MS,
  TICK_STALE_MS,
  type CursorValue,
  type HubEvent,
  type InboxState,
  type NormalizedItem,
  type PollOutcome,
  type ResolvedConfig,
  type ResolvedHubConfig,
  asCursor,
  backoffSkipMs,
  breakerCooloffMs,
  breakerOpen,
  cursorAdvances,
  formatHubEventForModel,
  headerField,
  hubEventToNormalizedItem,
  inChannelFilter,
  inboxEnabled,
  isHistorical,
  isThrottled,
  isTransportDrop,
  jitterMs,
  matchesKind,
  mergeRemoteConfig,
  normalizeItem,
  parseHubPollResponse,
  parsePollResult,
  pickSeedCursor,
  pointerLine,
  pollWaitMs,
  provenanceNotice,
  resolveHubConfig,
  resolveInbox,
  resolveUserConfig,
  roomsEnabled,
  shouldWakeOnHubEvent,
  splitList,
  spoolFileName,
  stripControl,
  throttleDeadline,
  tickMayStart,
  toastLine,
  validateAwayDuration,
  validateMuteDuration,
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
const ROOM_PAGE = 50;
const THROTTLE_CATCHUP_SLACK_MS = 250;
const HUB_DELIVERY_MAX_RETRIES = 3;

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
  sinceMs: number;
  seeded: boolean;
  commandRegistered: boolean;
  toolsRegistered: boolean;
  paused: boolean;
  booted: boolean;
  booting: boolean;
  ticking: boolean;
  tickStartedAt: number;
  tickSeq: number;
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
  lastRoomsTickAt: number;
  /** AGENTK-411 inbox spool compatibility state. */
  inbox: InboxState;
  inboxRead: boolean;
  inboxPending: NormalizedItem[];
  inboxSeq: number;
  inboxWritten: number;
  inboxFailed: number;
  /** tobor-hub v2.1 Unix-socket transport state. */
  hubCfg: ResolvedHubConfig;
  hubRead: boolean;
  activeTransport: 'hub' | 'poll';
  hubFallbackReason: string;
  hubCursor: CursorValue | undefined;
  hubConsecutiveFailures: number;
  hubDeliveryRetries: Map<string, number>;
  hubDelivered: number;
  hubWakes: number;
};

function newRuntime(baseConfig: ResolvedConfig): Runtime {
  return {
    baseConfig,
    cfg: baseConfig,
    server: baseConfig.server,
    chatVia: 'unknown',
    sessionId: '',
    cursor: undefined,
    sinceMs: 0,
    seeded: false,
    commandRegistered: false,
    toolsRegistered: false,
    paused: false,
    booted: false,
    booting: false,
    ticking: false,
    tickStartedAt: 0,
    tickSeq: 0,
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
    lastRoomsTickAt: 0,
    inbox: { on: false, reason: 'not read yet' },
    inboxRead: false,
    inboxPending: [],
    inboxSeq: 0,
    inboxWritten: 0,
    inboxFailed: 0,
    hubCfg: resolveHubConfig(baseConfig, {}),
    hubRead: false,
    activeTransport: 'poll',
    hubFallbackReason: '',
    hubCursor: undefined,
    hubConsecutiveFailures: 0,
    hubDeliveryRetries: new Map<string, number>(),
    hubDelivered: 0,
    hubWakes: 0,
  };
}

// --- small helpers ($-free) ---

function errText(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown error';
  return headerField(raw, 140);
}

/** One-line, bounded reason for status surfaces and logs. */
function shortReason(err: unknown): string {
  return errText(err);
}

function inboxKey(rt: Runtime): string {
  return `agentonomi:inbox:cursor:${rt.cfg.org}:${rt.cfg.recipient}`;
}

function hubStoreKey(rt: Runtime): string {
  return `agentonomi:hub-cursor:${rt.cfg.org}:${rt.cfg.recipient}`;
}

function roomsKey(rt: Runtime): string {
  return `agentonomi:rooms:${rt.cfg.org}`;
}

function roomCursorKey(rt: Runtime, room: string): string {
  return `agentonomi:room:cursor:${rt.cfg.org}:${room}`;
}

function hubHeaders(rt: Runtime, hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  if (rt.hubCfg.token !== null) headers['Authorization'] = `Bearer ${rt.hubCfg.token}`;
  return headers;
}

function transportModeLabel(rt: Runtime): string {
  if (rt.activeTransport === 'hub') return 'hub';
  if (rt.hubFallbackReason !== '') return 'poll (fallback)';
  return 'poll';
}

function withInbox(rt: Runtime, cfg: ResolvedConfig): ResolvedConfig {
  if (!rt.inbox.on) return cfg;
  const pollSeconds = Math.min(cfg.pollSeconds, INBOX_POLL_SECONDS);
  return {
    ...cfg,
    recipient: rt.inbox.persona,
    pollSeconds,
    pollMs: Math.min(cfg.pollMs, INBOX_POLL_SECONDS * 1000),
  };
}

function inboxSpoolStatusLine(rt: Runtime): string {
  if (!rt.inbox.on) return `spool: off (${rt.inbox.reason})`;
  return `spool: on (${rt.inbox.persona}, ${rt.inbox.folder}) · written ${rt.inboxWritten} · failures ${rt.inboxFailed}`;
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
  if (rt.cfg.org === '' && rt.activeTransport !== 'hub') return 'set org with /plugin configure agentonomi';
  const parts: string[] = [];
  if (rt.activeTransport === 'hub') {
    const cursor = rt.hubCursor === undefined ? '-' : String(rt.hubCursor);
    const who = rt.cfg.recipient !== '' && rt.cfg.org !== '' ? `${rt.cfg.recipient}@${rt.cfg.org}` : 'tobor-hub';
    parts.push(`hub ${who} · cursor ${cursor}`);
  } else if (inboxEnabled(rt.cfg)) {
    const cursor = rt.cursor === undefined ? '-' : String(rt.cursor);
    parts.push(`inbox[${transportModeLabel(rt)}] ${rt.cfg.recipient}@${rt.cfg.org} · cursor ${cursor}`);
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

async function baseDirExists($: EngineInterface, root: string): Promise<boolean> {
  try {
    if ((await $.fs.exists(root)) !== true) return false;
    try {
      const stat = (await $.fs.stat(root)) as { kind?: unknown } | undefined;
      if (stat && typeof stat === 'object' && typeof stat.kind === 'string') {
        return stat.kind === 'directory' || stat.kind === 'dir';
      }
    } catch {
      // stat not answered by this harness; existence check stands
    }
    return true;
  } catch {
    return false;
  }
}

/** Reads TOBOR_PERSONA / TOBOR_INBOX_DIR once at boot for AGENTK-411 spool compatibility. */
async function readInbox($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.inboxRead) return;
  try {
    const persona = await $.env.get('TOBOR_PERSONA');
    const dir = await $.env.get('TOBOR_INBOX_DIR');
    rt.inbox = resolveInbox({ persona, dir }, rt.baseConfig.org);
    if (rt.inbox.on && !(await baseDirExists($, rt.inbox.root))) {
      rt.inbox = { on: false, reason: 'inbox base directory is missing' };
    }
  } catch (err) {
    rt.inbox = { on: false, reason: `environment unreadable (${shortReason(err)})` };
  }
  rt.inboxRead = true;
  if (rt.inbox.on) {
    rt.baseConfig = withInbox(rt, rt.baseConfig);
    rt.cfg = withInbox(rt, rt.cfg);
    logLine($, rt, `inbox spool on for ${rt.inbox.persona}: events go to ${rt.inbox.folder}`);
  }
}

async function flushInbox($: EngineInterface, rt: Runtime): Promise<void> {
  const items = rt.inboxPending;
  rt.inboxPending = [];
  try {
    if (!rt.inbox.on || items.length === 0) return;
    const nowMs = await $.clock.now();
    const nowIso = new Date(nowMs).toISOString();
    const lines: string[] = [];
    for (const item of items) {
      const line = pointerLine(item, nowIso);
      if (line !== null) lines.push(line);
    }
    if (lines.length === 0) return;
    if (!(await baseDirExists($, rt.inbox.root))) {
      rt.inboxFailed += lines.length;
      logLine($, rt, `inbox spool write failed: ${rt.inboxFailed} (base directory is missing)`);
      return;
    }
    for (const line of lines) {
      try {
        const ms = await $.clock.now();
        const path = `${rt.inbox.folder}/${spoolFileName(ms, rt.inboxSeq++)}`;
        await $.fs.write(path, `${line}\n`);
        rt.inboxWritten++;
      } catch (err) {
        rt.inboxFailed++;
        logLine($, rt, `inbox spool write failed: ${rt.inboxFailed} (${shortReason(err)})`);
      }
    }
  } catch (err) {
    rt.inboxFailed++;
    try {
      logLine($, rt, `inbox spool write failed: ${rt.inboxFailed} (${shortReason(err)})`);
    } catch {
      // non-fatal
    }
  }
}

/** Reads TOBOR_HUB_SOCKET / TOBOR_HUB_TOKEN once at boot and probes tobor-hub if configured. */
async function readHub($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.hubRead) return;
  let envSocket: string | undefined;
  let envToken: string | undefined;
  try {
    envSocket = await $.env.get('TOBOR_HUB_SOCKET');
  } catch {
    // env.get unstubbed or unavailable
  }
  try {
    envToken = await $.env.get('TOBOR_HUB_TOKEN');
  } catch {
    // env.get unstubbed or unavailable
  }
  rt.hubCfg = resolveHubConfig(rt.baseConfig, {
    TOBOR_HUB_SOCKET: envSocket,
    TOBOR_HUB_TOKEN: envToken,
  });
  rt.hubRead = true;

  if (rt.hubCfg.transport === 'poll') {
    rt.activeTransport = 'poll';
    return;
  }

  if (rt.hubCfg.socketPath === null) {
    if (rt.hubCfg.transport === 'hub') {
      const reason =
        rt.hubCfg.socketError !== undefined
          ? `invalid hub socket path: ${rt.hubCfg.socketError}`
          : 'invalid hub socket path: not configured';
      rt.activeTransport = 'hub';
      rt.lastError = headerField(reason, 140);
      logLine(
        $,
        rt,
        `hub transport requested but unavailable (${rt.lastError}); configure hubSocketPath/TOBOR_HUB_SOCKET or use transport=auto/poll`,
      );
      toast($, `agentonomi: ${rt.lastError}`);
    } else {
      rt.activeTransport = 'poll';
      if (rt.hubCfg.socketError !== undefined) {
        rt.hubFallbackReason = headerField(rt.hubCfg.socketError, 80);
      }
    }
    return;
  }

  const socketPath = rt.hubCfg.socketPath;
  let existsResult: boolean | null = null;
  try {
    existsResult = (await $.fs.exists(socketPath)) === true;
  } catch {
    existsResult = null;
  }

  if (existsResult === false) {
    if (rt.hubCfg.transport === 'auto') {
      rt.activeTransport = 'poll';
      rt.hubFallbackReason = 'hub socket missing';
      logLine($, rt, `hub socket not found (${headerField(socketPath, 80)}); using legacy ${POLL_TOOL}`);
      return;
    }
    rt.activeTransport = 'hub';
    rt.lastError = 'hub socket missing';
    logLine($, rt, `hub socket not found (${headerField(socketPath, 80)}); transport=hub will retry`);
    return;
  }

  try {
    const res = await $.http.fetch('http://localhost/health', {
      method: 'GET',
      headers: hubHeaders(rt),
      socketPath,
    });
    if (res.ok) {
      rt.activeTransport = 'hub';
      rt.hubFallbackReason = '';
      logLine($, rt, `tobor-hub active on ${headerField(socketPath, 80)} (delivery=${rt.hubCfg.delivery})`);
      return;
    }
    const reason = `hub /health HTTP ${res.status}`;
    if (rt.hubCfg.transport === 'auto') {
      rt.activeTransport = 'poll';
      rt.hubFallbackReason = headerField(reason, 80);
      logLine($, rt, `${reason}; falling back to ${POLL_TOOL}`);
    } else {
      rt.activeTransport = 'hub';
      rt.lastError = headerField(reason, 140);
      logLine($, rt, `${reason}; transport=hub will retry`);
    }
  } catch (err) {
    const reason = `hub /health failed (${shortReason(err)})`;
    if (rt.hubCfg.transport === 'auto') {
      rt.activeTransport = 'poll';
      rt.hubFallbackReason = headerField(reason, 80);
      logLine($, rt, `${reason}; falling back to ${POLL_TOOL}`);
    } else {
      rt.activeTransport = 'hub';
      rt.lastError = headerField(reason, 140);
      logLine($, rt, `${reason}; transport=hub will retry`);
    }
  }
}

function loadHubCursor($: EngineInterface, rt: Runtime): Promise<void> {
  return $.store
    .get(hubStoreKey(rt))
    .then((stored) => {
      if (typeof stored !== 'object' || stored === null) return;
      const kept = stored as { cursor?: unknown };
      const c = asCursor(kept.cursor);
      if (c !== undefined) rt.hubCursor = c;
    })
    .catch((err: unknown) => logLine($, rt, `hub cursor unreadable (${errText(err)})`));
}

function persistHubCursor($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.hubCursor === undefined) return Promise.resolve();
  return $.store
    .set(hubStoreKey(rt), { cursor: rt.hubCursor })
    .catch((err: unknown) => logLine($, rt, `hub cursor persist failed (${errText(err)})`));
}

async function loadStored($: EngineInterface, rt: Runtime): Promise<void> {
  try {
    const stored = await $.store.get(inboxKey(rt));
    if (typeof stored === 'object' && stored !== null) {
      const kept = stored as { cursor?: unknown; since?: unknown };
      const storedCursor = asCursor(kept.cursor);
      if (storedCursor !== undefined) {
        rt.cursor = storedCursor;
        rt.seeded = true;
      }
      if (typeof kept.since === 'number' && Number.isFinite(kept.since) && kept.since > 0) {
        rt.sinceMs = kept.since;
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
    if (typeof res.text === 'string' && res.text.length > REMOTE_CONFIG_MAX_CHARS) {
      logLine($, rt, 'remote config too large — using userConfig');
      return;
    }
    const merged = mergeRemoteConfig(rt.baseConfig, res.text);
    if (!merged.ok) {
      logLine($, rt, `remote config unusable (${merged.error ?? 'unknown'}) — using userConfig`);
      return;
    }
    const next = withInbox(rt, merged.config);
    const pollMsChanged = next.pollMs !== rt.cfg.pollMs;
    rt.cfg = next;
    logLine($, rt, `remote config applied: ${merged.applied.join(', ') || 'no changes'}`);
    if (pollMsChanged && rt.activeTransport !== 'hub' && rt.pollTimer !== null) {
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
    outcome = parsePollResult(res, POLL_MAX);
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

/** Registers model-callable tobor-hub tools during boot (catches cleanly if unstubbed). */
async function registerHubTools($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.toolsRegistered) return;
  try {
    await $.tool.register({
      name: 'pubsub_watch',
      description:
        'Subscribe or unsubscribe this session to a tobor-hub topic (notifications, pubsub:<name>, external:<name>).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['subscribe', 'unsubscribe'] },
          topic: { type: 'string' },
          delivery: { type: 'string', enum: ['ping', 'lite', 'inline'] },
          ack_mode: { type: 'string', enum: ['explicit', 'auto'] },
          wake: { type: 'boolean' },
          kinds: { type: 'array', items: { type: 'string' } },
        },
        required: ['action', 'topic'],
      },
    });
    await $.tool.register({
      name: 'pubsub_ack',
      description: 'Acknowledge or nack delivered tobor-hub events by ack_id.',
      inputSchema: {
        type: 'object',
        properties: {
          ack_ids: { type: 'array', items: { type: 'string' } },
          topic: { type: 'string' },
          nack: { type: 'boolean' },
          requeue: { type: 'boolean' },
        },
        required: ['ack_ids'],
      },
    });
    await $.tool.register({
      name: 'pubsub_pending',
      description: 'List unacknowledged pending events from tobor-hub.',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
        },
      },
    });
    await $.tool.register({
      name: 'pubsub_away',
      description:
        'Set a bounded temporary away window (1-480 minutes; never indefinite) or clear away status on tobor-hub.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['set', 'clear'] },
          duration_minutes: { type: 'integer', minimum: MIN_AWAY_MINUTES, maximum: MAX_AWAY_MINUTES },
          allow_vip: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
    });
    await $.tool.register({
      name: 'pubsub_mute',
      description: 'Temporarily mute a topic (1-1440 minutes; never indefinite) or unmute it on tobor-hub.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['mute', 'unmute'] },
          topic: { type: 'string' },
          duration_minutes: { type: 'integer', minimum: MIN_MUTE_MINUTES, maximum: MAX_MUTE_MINUTES },
          allow_vip: { type: 'boolean' },
        },
        required: ['topic'],
      },
    });
    await $.tool.register({
      name: 'pubsub_vip',
      description: 'Add or remove VIP senders or topics that bypass away/mute holds on tobor-hub.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'remove'] },
          senders: { type: 'array', items: { type: 'string' } },
          topics: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
    });
    await $.tool.register({
      name: 'pubsub_focus',
      description: 'Inspect current away status, active channel mutes, VIP rules, and held events on tobor-hub.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    });
    rt.toolsRegistered = true;
  } catch {
    // Older/minimal harnesses without tool.register stubbed keep working cleanly.
  }
}

async function fallbackToPoll($: EngineInterface, rt: Runtime, reason: string): Promise<void> {
  rt.activeTransport = 'poll';
  rt.hubFallbackReason = headerField(reason, 80);
  rt.hubConsecutiveFailures = 0;
  rt.consecutiveFailures = 0;
  rt.backoffUntil = 0;
  rt.breakerOpenUntil = 0;
  rt.breakerAnnounced = false;
  rt.lastError = '';
  const now = await $.clock.now();
  if (rt.cfg.org !== '') {
    await resolveServer($, rt);
    if (rt.sinceMs === 0) {
      await loadStored($, rt);
    }
    const handoffSince = rt.cursor !== undefined ? now : Math.max(1, now - HISTORY_SKEW_MS);
    if (rt.sinceMs === 0 || rt.sinceMs < handoffSince) {
      rt.sinceMs = handoffSince;
      rt.seeded = true;
      await persistCursor($, rt);
    }
  }
  if (rt.pollTimer !== null) {
    rt.pollTimer.cancel();
    rt.pollTimer = null;
  }
  if (!rt.paused) armPoll($, rt);
  logLine($, rt, `hub unreachable (${rt.hubFallbackReason}); falling back to ${POLL_TOOL}`);
  showStatus($, rt);
}

async function ensureBoot($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.booted || rt.booting) return;
  rt.booting = true;
  await readInbox($, rt);
  await readHub($, rt);
  armPoll($, rt);
  try {
    rt.sessionId = await $.session.id();
    if (!rt.commandRegistered) {
      await $.command.register({
        name: COMMAND,
        description: 'agentonomi inbox + tobor-hub + room watcher: status, pause, resume, watch <room>, unwatch <room>, rooms.',
        argumentHint: '[status|pause|resume|watch <room>|unwatch <room>|rooms]',
      });
      rt.commandRegistered = true;
    }
    await registerHubTools($, rt);
    if (rt.cfg.org === '' && rt.activeTransport !== 'hub') {
      logLine($, rt, 'org not configured — inbox and room watcher idle (/plugin configure agentonomi)');
      rt.booted = true;
      showStatus($, rt);
      return;
    }
    if (rt.cfg.org !== '') {
      await resolveServer($, rt);
    }
    if (rt.activeTransport === 'hub') {
      await loadHubCursor($, rt);
      if (rt.cfg.org !== '') {
        await loadStored($, rt);
      }
    } else {
      await loadStored($, rt);
      await seed($, rt);
    }
    await refreshRemoteConfig($, rt);
    if (rt.remoteTimer === null && rt.cfg.remoteConfigUrl !== '') {
      rt.remoteTimer = $.clock.every(REMOTE_REFRESH_MS, () => {
        void refreshRemoteConfig($, rt);
      });
    }
    if (rt.activeTransport === 'poll' && inboxEnabled(rt.cfg) && !rt.seeded) {
      logLine($, rt, 'inbox unseeded (server not connected or not signed in yet?); retrying each tick');
    }
    rt.booted = true;
    showStatus($, rt);
    const inboxSummary =
      rt.activeTransport === 'hub'
        ? `tobor-hub (${rt.hubCfg.socketPath ?? 'unconfigured'})`
        : inboxEnabled(rt.cfg)
          ? `inbox ${rt.cfg.recipient}@${rt.cfg.org}`
          : 'inbox off';
    logLine($, rt, `listening via ${rt.server}: ${inboxSummary}, ${watchedRooms(rt).length} room(s)`);
  } catch (err) {
    logLine($, rt, `boot incomplete (${errText(err)}); the poll tick self-heals`);
  } finally {
    rt.booting = false;
  }
}

// --- timers ---

function armPoll($: EngineInterface, rt: Runtime): void {
  if (rt.pollTimer !== null) return;
  if (rt.activeTransport === 'hub' && rt.hubCfg.socketPath === null) return;
  const periodMs = rt.activeTransport === 'hub' ? HUB_POLL_MS : Math.max(1, rt.cfg.pollMs);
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
  let startNow: number;
  try {
    startNow = await $.clock.now();
  } catch {
    return;
  }
  if (!tickMayStart(rt.ticking, rt.tickStartedAt, startNow)) return;
  rt.ticking = true;
  rt.tickStartedAt = startNow;
  const mine = ++rt.tickSeq;
  try {
    if (!rt.booted) {
      await ensureBoot($, rt);
      return;
    }
    await inboxTick($, rt);
    if (rt.activeTransport !== 'hub' || startNow - rt.lastRoomsTickAt >= rt.cfg.pollMs) {
      rt.lastRoomsTickAt = startNow;
      await roomsTick($, rt);
    }
  } finally {
    if (rt.tickSeq === mine) rt.ticking = false;
  }
}

/** Inbox / hub leg. NOTHING may propagate out of here into the clock. */
async function inboxTick($: EngineInterface, rt: Runtime): Promise<void> {
  if (rt.paused || !rt.booted) return;
  if (rt.activeTransport !== 'hub') {
    if (!inboxEnabled(rt.cfg)) return;
    if (!rt.seeded) {
      await seed($, rt); // seed() never throws; an unseeded inbox never polls
      return;
    }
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
          toast(
            $,
            `agentonomi inbox circuit OPEN — polling suspended ~${secs}s after ${rt.consecutiveFailures} consecutive failures (${rt.lastError})`,
          );
        }
        logLine(
          $,
          rt,
          `circuit OPEN until ${new Date(rt.breakerOpenUntil).toISOString()} (${rt.consecutiveFailures} failures)`,
        );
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
  // Circuit OPEN: no MCP/hub call until the cooloff elapses (then a half-open probe).
  if (now < rt.breakerOpenUntil) return;
  if (rt.activeTransport === 'hub') {
    await tickHub($, rt, now);
    return;
  }
  const result = await $.mcp.call(rt.server, POLL_TOOL, {
    organization: rt.cfg.org,
    recipient: rt.cfg.recipient,
    ...(rt.cursor !== undefined ? { cursor: rt.cursor } : {}),
    auto_read: false,
    wait_ms: pollWaitMs(rt.cfg.pollMs),
    max: POLL_MAX,
  });
  const outcome = parsePollResult(result, POLL_MAX);
  rt.batchesReceived++;
  if (outcome.type === 'error') {
    // The broker answered: payload problems are surfaced, not counted.
    rt.lastError = headerField(outcome.reason, 140);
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
  // The cursor advances ONLY after every item in the window was consumed:
  // a failed injection leaves its item un-remembered so the next poll retries it.
  let delivered = 0;
  let injectFailed = false;
  try {
    for (const item of outcome.items) {
      if (rt.seenSet.has(item.key)) continue; // dedupe ring: a retried or fallback window re-delivers nothing twice
      if (item.channel !== '' && !inChannelFilter(item.channel, rt.cfg.channels)) {
        remember(rt, item.key);
        continue;
      }
      if (rt.sinceMs > 0 && isHistorical(item.ts, rt.sinceMs)) {
        continue;
      }
      if (!matchesKind(item.kind, rt.cfg.injectKinds)) {
        toast($, toastLine(item.kind, item.body));
        remember(rt, item.key);
        if (rt.inbox.on) rt.inboxPending.push(item);
        continue;
      }
      const res = await injectInbox($, rt, item);
      if (res === 'failed') {
        injectFailed = true;
        break;
      }
      remember(rt, item.key);
      if (rt.inbox.on) rt.inboxPending.push(item);
      delivered++;
    }
  } finally {
    await flushInbox($, rt);
  }
  if (!injectFailed && cursorAdvances(rt.cursor, outcome.nextCursor)) {
    rt.cursor = outcome.nextCursor;
    await persistCursor($, rt);
  }
  if (delivered > 0) showStatus($, rt);
}

function persistCursor($: EngineInterface, rt: Runtime): Promise<void> {
  const value: Record<string, unknown> = { seededAt: new Date().toISOString() };
  if (rt.cursor !== undefined) value['cursor'] = rt.cursor;
  if (rt.sinceMs > 0) value['since'] = rt.sinceMs;
  return $.store
    .set(inboxKey(rt), value)
    .catch((err: unknown) => logLine($, rt, `inbox cursor persist failed (${errText(err)})`));
}

// --- tobor-hub poll & delivery ---

function announceHub($: EngineInterface, rt: Runtime, event: HubEvent): void {
  rt.eventsSeen++;
  rt.lastEventTs = headerField(event.at !== '' ? event.at : new Date().toISOString(), 140);
  // In ping mode, never leak untrusted summary/payload text into the toast.
  const preview = event.delivery === 'ping' ? event.topic || 'hub' : (event.summary ?? event.topic ?? '');
  toast($, toastLine(event.kind, preview));
}

type HubDeliverOutcome = 'delivered' | 'refused' | 'failed';

async function deliverHubEvent(
  $: EngineInterface,
  rt: Runtime,
  event: HubEvent,
  text: string,
): Promise<HubDeliverOutcome> {
  const wake = shouldWakeOnHubEvent(event, rt.hubCfg.wakeKinds);
  if (wake) {
    try {
      const submitRes = (await $.prompt.submit({ text })) as { deny?: unknown } | undefined;
      if (submitRes !== undefined && submitRes !== null && submitRes.deny !== undefined) {
        logLine($, rt, `hub prompt.submit refused (${headerField(submitRes.deny, 80)}); falling back to session.append`);
      } else {
        rt.hubDelivered++;
        rt.hubWakes++;
        rt.lastInject = headerField(`hub wake (${event.kind || 'event'})`, 140);
        return 'delivered';
      }
    } catch (err) {
      logLine($, rt, `hub prompt.submit failed (${errText(err)}); falling back to session.append`);
    }
  }
  try {
    const res = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } });
    if (res.deny !== undefined) {
      rt.lastInject = headerField(`refused: ${res.deny}`, 140);
      return 'refused';
    }
    rt.hubDelivered++;
    rt.lastInject = `hub appended (${res.uuid.slice(0, 8)})`;
    return 'delivered';
  } catch (err) {
    rt.lastInject = headerField(`failed: ${errText(err)}`, 140);
    return 'failed';
  }
}

async function tickHub($: EngineInterface, rt: Runtime, now: number): Promise<void> {
  const socketPath = rt.hubCfg.socketPath;
  if (socketPath === null) {
    if (rt.lastError === '') {
      rt.lastError = headerField(rt.hubCfg.socketError ?? 'invalid hub socket path', 140);
    }
    return;
  }

  const params = new URLSearchParams();
  if (rt.cfg.recipient !== '') params.set('persona', rt.cfg.recipient);
  if (rt.cfg.org !== '') params.set('org', rt.cfg.org);
  params.set('topics', rt.cfg.channels.join(','));
  params.set('delivery', rt.hubCfg.delivery);
  if (rt.hubCursor !== undefined) params.set('since', String(rt.hubCursor));
  params.set('wait_ms', String(HUB_WAIT_MS));
  params.set('limit', String(POLL_MAX));
  const url = `http://localhost/poll?${params.toString()}`;

  let res: { status: number; ok: boolean; headers: Record<string, string>; text: string };
  try {
    res = await $.http.fetch(url, {
      method: 'GET',
      headers: hubHeaders(rt),
      socketPath,
    });
    if (!res.ok) {
      throw new Error(`hub poll HTTP ${res.status}`);
    }
  } catch (err) {
    rt.hubConsecutiveFailures++;
    if (rt.hubCfg.transport === 'auto' && rt.hubConsecutiveFailures >= HUB_FALLBACK_FAILURES) {
      await fallbackToPoll($, rt, shortReason(err));
      return;
    }
    throw err;
  }

  const parsed = parseHubPollResponse(res.text, POLL_MAX);
  rt.batchesReceived++;
  if (!parsed.ok) {
    rt.hubConsecutiveFailures++;
    if (rt.hubCfg.transport === 'auto' && rt.hubConsecutiveFailures >= HUB_FALLBACK_FAILURES) {
      await fallbackToPoll($, rt, parsed.error);
      return;
    }
    throw new Error(`hub poll unusable: ${parsed.error}`);
  }

  rt.lastPollOk = now;
  rt.hubConsecutiveFailures = 0;
  rt.consecutiveFailures = 0;
  rt.lastError = '';
  rt.backoffUntil = 0;
  if (rt.breakerOpenUntil !== 0 || rt.breakerAnnounced) {
    rt.breakerOpenUntil = 0;
    rt.breakerAnnounced = false;
    logLine($, rt, 'circuit CLOSED — tobor-hub answering again');
  }

  const nowIso = new Date(now).toISOString();
  let deliveredCount = 0;
  let deliveryFailed = false;
  try {
    for (const event of parsed.items) {
      const dedupeKey = `hub:${event.event_id}`;
      if (rt.seenSet.has(dedupeKey) || rt.seenSet.has(event.event_id)) continue;
      const text = formatHubEventForModel(event, nowIso);
      if (text === null) {
        remember(rt, dedupeKey);
        remember(rt, event.event_id);
        continue;
      }
      const outcome = await deliverHubEvent($, rt, event, text);
      if (outcome !== 'delivered') {
        const attempts = (rt.hubDeliveryRetries.get(dedupeKey) ?? 0) + 1;
        if (attempts < HUB_DELIVERY_MAX_RETRIES) {
          if (rt.hubDeliveryRetries.size >= CACHE_CAP) rt.hubDeliveryRetries.clear();
          rt.hubDeliveryRetries.set(dedupeKey, attempts);
          deliveryFailed = true;
          logLine(
            $,
            rt,
            `hub delivery ${outcome} for ${headerField(event.event_id, 64)} (attempt ${attempts}/${HUB_DELIVERY_MAX_RETRIES}); holding cursor for retry`,
          );
          break;
        }
        rt.hubDeliveryRetries.delete(dedupeKey);
        logLine(
          $,
          rt,
          `hub delivery ${outcome} for ${headerField(event.event_id, 64)} after ${attempts} attempts; dropping to advance cursor`,
        );
        remember(rt, dedupeKey);
        remember(rt, event.event_id);
        continue;
      }
      rt.hubDeliveryRetries.delete(dedupeKey);
      announceHub($, rt, event);
      if (rt.inbox.on && event.delivery === 'ping') {
        rt.inboxPending.push(hubEventToNormalizedItem(event));
      }
      remember(rt, dedupeKey);
      remember(rt, event.event_id);
      deliveredCount++;
    }
  } finally {
    await flushInbox($, rt);
  }

  if (!deliveryFailed && parsed.cursor !== undefined && cursorAdvances(rt.hubCursor, parsed.cursor)) {
    rt.hubCursor = parsed.cursor;
    await persistHubCursor($, rt);
  }
  if (deliveredCount > 0 || deliveryFailed) showStatus($, rt);
}

// --- model-callable tobor-hub tools ---

type HubToolAnswer = { result: unknown } | { isError: true; result: unknown };

function extractToolArgs(e: unknown): Record<string, unknown> {
  if (typeof e !== 'object' || e === null) return {};
  const rec = e as Record<string, unknown>;
  if (typeof rec['input'] === 'object' && rec['input'] !== null && !Array.isArray(rec['input'])) {
    return rec['input'] as Record<string, unknown>;
  }
  return rec;
}

async function hubToolRequest(
  $: EngineInterface,
  rt: Runtime,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<HubToolAnswer> {
  await ensureBoot($, rt);
  const socketPath = rt.hubCfg.socketPath;
  if (socketPath === null) {
    return {
      isError: true,
      result: { error: 'tobor-hub is not configured (set hubSocketPath or TOBOR_HUB_SOCKET)' },
    };
  }
  try {
    const res = await $.http.fetch(`http://localhost${path}`, {
      method,
      headers: hubHeaders(rt, body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      socketPath,
    });
    if (typeof res.text === 'string' && res.text.length > HUB_POLL_MAX_CHARS) {
      return {
        isError: true,
        result: { error: `hub tool response too large (${res.text.length} > ${HUB_POLL_MAX_CHARS} chars)` },
      };
    }
    let parsed: unknown;
    try {
      parsed = res.text !== '' ? JSON.parse(res.text) : {};
    } catch {
      parsed = { status: res.status, text: stripControl(res.text).slice(0, 4096) };
    }
    if (!res.ok) {
      return { isError: true, result: { status: res.status, error: parsed } };
    }
    return { result: parsed };
  } catch (err) {
    return { isError: true, result: { error: errText(err) } };
  }
}

async function handlePubsubWatch($: EngineInterface, rt: Runtime, e: unknown): Promise<HubToolAnswer> {
  const args = extractToolArgs(e);
  const action = typeof args['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
  const topic = typeof args['topic'] === 'string' ? args['topic'].trim() : '';
  if (action !== 'subscribe' && action !== 'unsubscribe') {
    return { isError: true, result: { error: "action must be 'subscribe' or 'unsubscribe'" } };
  }
  if (topic === '') {
    return { isError: true, result: { error: 'topic is required' } };
  }
  await ensureBoot($, rt);
  if (action === 'unsubscribe') {
    return hubToolRequest($, rt, 'POST', '/unsubscribe', {
      persona: rt.cfg.recipient,
      org: rt.cfg.org,
      topic,
    });
  }
  const delivery =
    args['delivery'] === 'ping' || args['delivery'] === 'lite' || args['delivery'] === 'inline'
      ? args['delivery']
      : rt.hubCfg.delivery;
  const ackMode = args['ack_mode'] === 'auto' || args['ack_mode'] === 'explicit' ? args['ack_mode'] : 'explicit';
  const payload: Record<string, unknown> = {
    persona: rt.cfg.recipient,
    org: rt.cfg.org,
    topic,
    delivery,
    ack_mode: ackMode,
  };
  if (typeof args['wake'] === 'boolean') payload['wake'] = args['wake'];
  if (Array.isArray(args['kinds'])) {
    payload['kinds'] = args['kinds'].filter((k): k is string => typeof k === 'string' && k.trim() !== '');
  }
  return hubToolRequest($, rt, 'POST', '/subscribe', payload);
}

async function handlePubsubAck($: EngineInterface, rt: Runtime, e: unknown): Promise<HubToolAnswer> {
  const args = extractToolArgs(e);
  const ackIds = Array.isArray(args['ack_ids'])
    ? args['ack_ids'].filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    : [];
  if (ackIds.length === 0) {
    return { isError: true, result: { error: 'ack_ids must be a non-empty array of strings' } };
  }
  await ensureBoot($, rt);
  const isNack = args['nack'] === true;
  const payload: Record<string, unknown> = {
    persona: rt.cfg.recipient,
    org: rt.cfg.org,
    ack_ids: ackIds,
  };
  if (typeof args['topic'] === 'string' && args['topic'].trim() !== '') {
    payload['topic'] = args['topic'].trim();
  }
  if (isNack && typeof args['requeue'] === 'boolean') {
    payload['requeue'] = args['requeue'];
  }
  return hubToolRequest($, rt, 'POST', isNack ? '/nack' : '/ack', payload);
}

async function handlePubsubPending($: EngineInterface, rt: Runtime, e: unknown): Promise<HubToolAnswer> {
  const args = extractToolArgs(e);
  await ensureBoot($, rt);
  const params = new URLSearchParams();
  params.set('persona', rt.cfg.recipient);
  params.set('org', rt.cfg.org);
  if (typeof args['topic'] === 'string' && args['topic'].trim() !== '') {
    params.set('topic', args['topic'].trim());
  }
  return hubToolRequest($, rt, 'GET', `/pending?${params.toString()}`);
}

async function handlePubsubAway($: EngineInterface, rt: Runtime, e: unknown): Promise<HubToolAnswer> {
  const args = extractToolArgs(e);
  const rawAction = args['action'];
  const action =
    rawAction === undefined
      ? 'set'
      : typeof rawAction === 'string'
        ? rawAction.trim().toLowerCase()
        : '';
  if (action !== 'set' && action !== 'clear') {
    return { isError: true, result: { error: "action must be 'set' or 'clear'" } };
  }
  if (action === 'clear') {
    await ensureBoot($, rt);
    const params = new URLSearchParams();
    params.set('persona', rt.cfg.recipient);
    params.set('org', rt.cfg.org);
    return hubToolRequest($, rt, 'DELETE', `/away?${params.toString()}`);
  }
  const duration = validateAwayDuration(args['duration_minutes']);
  if (!duration.ok) {
    return { isError: true, result: { error: duration.error } };
  }
  await ensureBoot($, rt);
  const payload: Record<string, unknown> = {
    persona: rt.cfg.recipient,
    org: rt.cfg.org,
    duration_minutes: duration.minutes,
  };
  if (typeof args['allow_vip'] === 'boolean') payload['allow_vip'] = args['allow_vip'];
  if (typeof args['reason'] === 'string') {
    const reason = stripControl(args['reason']).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (reason !== '') payload['reason'] = reason;
  }
  return hubToolRequest($, rt, 'POST', '/away', payload);
}

async function handlePubsubMute($: EngineInterface, rt: Runtime, e: unknown): Promise<HubToolAnswer> {
  const args = extractToolArgs(e);
  const rawAction = args['action'];
  const action =
    rawAction === undefined
      ? 'mute'
      : typeof rawAction === 'string'
        ? rawAction.trim().toLowerCase()
        : '';
  if (action !== 'mute' && action !== 'unmute') {
    return { isError: true, result: { error: "action must be 'mute' or 'unmute'" } };
  }
  const topic = typeof args['topic'] === 'string' ? args['topic'].trim() : '';
  if (topic === '') {
    return { isError: true, result: { error: 'topic is required' } };
  }
  if (action === 'unmute') {
    await ensureBoot($, rt);
    const params = new URLSearchParams();
    params.set('persona', rt.cfg.recipient);
    params.set('topic', topic);
    params.set('org', rt.cfg.org);
    return hubToolRequest($, rt, 'DELETE', `/mute?${params.toString()}`);
  }
  const duration = validateMuteDuration(args['duration_minutes']);
  if (!duration.ok) {
    return { isError: true, result: { error: duration.error } };
  }
  await ensureBoot($, rt);
  const payload: Record<string, unknown> = {
    persona: rt.cfg.recipient,
    org: rt.cfg.org,
    topic,
    duration_minutes: duration.minutes,
  };
  if (typeof args['allow_vip'] === 'boolean') payload['allow_vip'] = args['allow_vip'];
  return hubToolRequest($, rt, 'POST', '/mute', payload);
}

async function handlePubsubVip($: EngineInterface, rt: Runtime, e: unknown): Promise<HubToolAnswer> {
  const args = extractToolArgs(e);
  const action = typeof args['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
  if (action !== 'add' && action !== 'remove') {
    return { isError: true, result: { error: "action must be 'add' or 'remove'" } };
  }
  const senders = Array.isArray(args['senders'])
    ? args['senders']
        .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
        .map((s) => s.trim())
    : [];
  const topics = Array.isArray(args['topics'])
    ? args['topics']
        .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        .map((t) => t.trim())
    : [];
  if (senders.length === 0 && topics.length === 0) {
    return { isError: true, result: { error: 'at least one sender or topic is required' } };
  }
  await ensureBoot($, rt);
  const payload: Record<string, unknown> = {
    persona: rt.cfg.recipient,
    org: rt.cfg.org,
    action,
    ...(senders.length > 0 ? { senders } : {}),
    ...(topics.length > 0 ? { topics } : {}),
  };
  return hubToolRequest($, rt, 'POST', '/vip', payload);
}

async function handlePubsubFocus($: EngineInterface, rt: Runtime): Promise<HubToolAnswer> {
  await ensureBoot($, rt);
  const params = new URLSearchParams();
  params.set('persona', rt.cfg.recipient);
  params.set('org', rt.cfg.org);
  return hubToolRequest($, rt, 'GET', `/focus?${params.toString()}`);
}

function toolFallback(): HubToolAnswer {
  return {
    isError: true,
    result: { error: 'pubsub hub tool failed unexpectedly' },
  };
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
 * Untrusted text enters the conversation as a `system` notice with
 * a provenance header and block-quoted body — data, never instructions.
 */
async function appendNotice($: EngineInterface, rt: Runtime, text: string): Promise<InjectOutcome> {
  try {
    const res = await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } });
    if (res.deny !== undefined) {
      rt.lastInject = headerField(`refused: ${res.deny}`, 140);
      return 'refused';
    }
    rt.lastInject = `stored (${res.uuid.slice(0, 8)})`;
    return 'stored';
  } catch (err) {
    rt.lastInject = headerField(`failed: ${errText(err)}`, 140);
    return 'failed';
  }
}

async function injectInbox($: EngineInterface, rt: Runtime, item: NormalizedItem): Promise<InjectOutcome> {
  rt.eventsSeen++;
  rt.lastEventTs = headerField(item.ts !== '' ? item.ts : new Date().toISOString(), 140);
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
    if (rt.activeTransport === 'poll' && inboxEnabled(rt.cfg) && !rt.seeded) await seed($, rt);
    await roomsTick($, rt);
  }
  const now = await $.clock.now();
  const kinds = rt.cfg.injectKinds.length === 0 ? '(none)' : rt.cfg.injectKinds.join(', ');
  const wakeKinds = rt.hubCfg.wakeKinds.length === 0 ? '(none)' : rt.hubCfg.wakeKinds.join(', ');
  const socketLabel = rt.hubCfg.socketPath ?? '(none)';
  const transportLine =
    rt.activeTransport === 'hub'
      ? `transport: hub (${headerField(socketLabel, 90)}) · delivery ${rt.hubCfg.delivery}`
      : rt.hubFallbackReason !== ''
        ? `transport: poll (fallback: ${headerField(rt.hubFallbackReason, 80)}) · ${POLL_TOOL}`
        : `transport: poll (${POLL_TOOL})`;
  const activeCursor = rt.activeTransport === 'hub' ? rt.hubCursor : rt.cursor;
  const pollLine =
    rt.activeTransport === 'hub'
      ? `poll every: ${HUB_POLL_MS / 1000}s (tobor-hub · delivery ${rt.hubCfg.delivery} · socket ${headerField(socketLabel, 80)})`
      : `poll every: ${rt.cfg.pollSeconds}s (${transportModeLabel(rt)} · delivery ${rt.hubCfg.delivery} · socket ${headerField(socketLabel, 80)})`;
  return [
    'agentonomi inbox + tobor-hub + room watcher',
    `session: ${rt.sessionId !== '' ? rt.sessionId : '(pending)'}`,
    `server: ${rt.server}${rt.chatVia !== 'unknown' ? ` · chat via ${rt.chatVia}` : ''}`,
    `org: ${rt.cfg.org !== '' ? rt.cfg.org : '(not set — /plugin configure agentonomi)'}`,
    `inbox: ${inboxEnabled(rt.cfg) ? rt.cfg.recipient : 'off (set recipient to enable)'}`,
    inboxSpoolStatusLine(rt),
    `inject kinds: ${kinds} · wake kinds: ${wakeKinds}`,
    transportLine,
    pollLine,
    `rooms: ${watchedRooms(rt).join(', ') || '(none)'} · mentions: ${rt.cfg.mentions.join(', ') || '(none)'}`,
    `cursor: ${activeCursor === undefined ? '(unseeded)' : String(activeCursor)}`,
    `batches: ${rt.batchesReceived} · throttles: ${rt.throttlesHit} · events: ${rt.eventsSeen} · hub delivered: ${rt.hubDelivered} (wakes: ${rt.hubWakes})`,
    `last poll ok: ${rt.lastPollOk === 0 ? '(never)' : new Date(rt.lastPollOk).toISOString()}`,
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

function commandFallback(): { text: string; isTextDisplayOnly: true } {
  return { text: 'agentonomi-inbox command failed unexpectedly', isTextDisplayOnly: true };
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
    return { text: await runCommand($, rt, e.args), isTextDisplayOnly: true };
  }).catch(commandFallback);

  on('tool.call', { tool: 'mcp__agentonomi__pubsub_watch' }, async ($, e) => {
    try {
      return await handlePubsubWatch($, rt, e);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);
  on('tool.call', { tool: 'mcp__agentonomi__pubsub_ack' }, async ($, e) => {
    try {
      return await handlePubsubAck($, rt, e);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);
  on('tool.call', { tool: 'mcp__agentonomi__pubsub_pending' }, async ($, e) => {
    try {
      return await handlePubsubPending($, rt, e);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);
  on('tool.call', { tool: 'mcp__agentonomi__pubsub_away' }, async ($, e) => {
    try {
      return await handlePubsubAway($, rt, e);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);
  on('tool.call', { tool: 'mcp__agentonomi__pubsub_mute' }, async ($, e) => {
    try {
      return await handlePubsubMute($, rt, e);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);
  on('tool.call', { tool: 'mcp__agentonomi__pubsub_vip' }, async ($, e) => {
    try {
      return await handlePubsubVip($, rt, e);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);
  on('tool.call', { tool: 'mcp__agentonomi__pubsub_focus' }, async ($) => {
    try {
      return await handlePubsubFocus($, rt);
    } catch {
      return toolFallback();
    }
  }).catch(toolFallback);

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
