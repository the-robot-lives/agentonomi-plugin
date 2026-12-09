#!/usr/bin/env node
// agentonomi-room-watch: hold a Phoenix Channels (v2) socket to agentonomi.com,
// join chat:room:<room-uuid>, print ONE stdout line per new or edited message.
// Built for the Monitor tool: each line is one event. Zero deps (Node >= 22,
// built-in WebSocket and fetch).
//
// Credential (key lane only; OAuth users get the in-session room watcher from
// the plugin's hooks instead, which needs no credential):
//   AGENTONOMI_API_KEY      setup key from agentonomi.com/app/profile/mcp-setup
//   TOBOR_LOCKER_AUTH_TOKEN accepted as an alias
//   AGENTONOMI_ROOM_TOKEN   an already-minted MCP JWT (skips the exchange)
// A raw setup key is exchanged for a short-lived socket token at
// POST https://<host>/api/mcp/browser-bootstrap and re-exchanged when it
// expires. No credential is ever printed or logged.

const err = (m) => process.stderr.write(`agentonomi-room-watch: ${m}\n`);
const out = (l) => process.stdout.write(l + "\n");

// ---- pure helpers (exported for tests; no I/O) ----

/** expiresAt as epoch ms, epoch seconds, or ISO string -> ms (NaN if unparseable). */
export function toMs(v) {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") return Date.parse(v);
  return NaN;
}

export const clampSnippet = (n) => Math.max(80, Math.min(1000, Number.isFinite(n) ? n : 300));

/** "--mentions a,b" specs -> handle list: no @, lower-case, deduped, max 20 x 64 chars. */
export function parseMentionList(specs) {
  const seen = new Set();
  for (const spec of specs || []) {
    for (let tok of String(spec).split(",")) {
      tok = tok.trim().replace(/^@+/, "").toLowerCase();
      if (tok) seen.add(tok.slice(0, 64));
    }
  }
  return [...seen].slice(0, 20);
}

/** Whole-token @handles in the content plus a lite row's server-parsed `mentions`. */
export function mentionTokens(src) {
  const set = new Set();
  const text = typeof src === "string" ? src : String((src && src.content) ?? "");
  const re = /@([A-Za-z0-9_-]+)/g;
  let m;
  while ((m = re.exec(text))) set.add(m[1].toLowerCase());
  if (src && typeof src === "object" && Array.isArray(src.mentions)) {
    for (const x of src.mentions) if (typeof x === "string" && x) set.add(x.replace(/^@+/, "").toLowerCase());
  }
  return set;
}

export function senderIsHuman(p) {
  const prof = p.sender_profile || {};
  if (prof.kind === "human" || prof.kind === "user" || prof.type === "human" || prof.is_human === true || prof.human === true) return true;
  if (prof.kind != null || prof.type != null || prof.is_human != null || prof.human != null) return false;
  return p.sender_kind === "human" || p.sender_kind === "user";
}

export const isTicketEvent = (p) => !!p && p.kind === "ticket_event";

/** "ticket <KEY> <event>" from a ticket_event row's JSON content; null if unparseable. */
export function compactTicket(p) {
  let j = null;
  try { j = JSON.parse(p.content); } catch { return null; }
  if (!j || typeof j !== "object") return null;
  const key = j.ticket && typeof j.ticket === "object" ? j.ticket.key : j.key;
  if (key == null && j.event == null) return null;
  return `ticket ${key == null ? "?" : String(key)} ${j.event == null ? "?" : String(j.event)}`;
}

/** Client-side stand-in for the server filter, for servers that ignore join params. */
export function passesClientFilter(p, cfg) {
  if (isTicketEvent(p)) return cfg.includeTicketEvents !== false;
  const hasFilter = (cfg.mentions && cfg.mentions.length > 0) || cfg.includeHumans === true;
  if (!hasFilter) return true;
  if (cfg.includeHumans === true && senderIsHuman(p)) return true;
  const toks = mentionTokens(p);
  if (toks.has("everyone")) return true;
  for (const m of cfg.mentions || []) if (toks.has(m)) return true;
  return false;
}

/** Strips control characters so a message can never forge extra output lines. */
export function oneLine(s) {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

export function messageBody(p, snip) {
  const tick = compactTicket(p);
  if (tick) return tick;
  if (p.snippet != null) {
    const s = oneLine(p.snippet);
    if (p.truncated === true) {
      const n = Math.max(0, (typeof p.length === "number" ? p.length : s.length) - s.length);
      return `${s} …(+${n} chars)`;
    }
    return s;
  }
  const full = oneLine(p.content);
  return full.length > snip ? `${full.slice(0, snip)} …(+${full.length - snip} chars)` : full;
}

/** One stdout line per message row; null = suppressed by --ignore-sender. */
export function renderMessage(kind, p, cfg) {
  const prof = p.sender_profile || {};
  const tick = isTicketEvent(p);
  const name = oneLine(tick ? "system" : (prof.display_name || prof.name || prof.persona || p.sender || "unknown"));
  const human = !tick && senderIsHuman(p);
  const iso = oneLine(p.inserted_at || p.created_at || new Date().toISOString());
  const keys = [name, p.sender, prof.slug, prof.handle].filter(Boolean).map((x) => String(x).toLowerCase());
  if (cfg.ignore.some((x) => keys.includes(x))) return null;
  return `${kind} ${iso} ${oneLine(p.id)} ${name}${human ? " (human)" : ""}: ${messageBody(p, cfg.snippet)}`;
}

/** A JWT has three base64url segments; anything else is treated as a raw setup key. */
export const looksLikeJwt = (t) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(t);

export const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s));

// ---- CLI / networking ----

function usage(code) {
  (code ? process.stderr : process.stdout).write(
    "usage: agentonomi-room-watch <room-uuid> [--host agentonomi.com] [--ignore-sender NAME]... [--no-edits]\n" +
    "                             [--lite] [--snippet N] [--mentions A,B]... [--include-humans] [--no-ticket-events] [--debug]\n" +
    "credential: AGENTONOMI_API_KEY (setup key) or AGENTONOMI_ROOM_TOKEN (MCP JWT); never printed.\n" +
    "find a room's UUID with Chat_ListRooms (agentonomi MCP) or from its URL /app/<org>/chat/<uuid>.\n");
  process.exit(code);
}

async function main() {
  const argv = process.argv.slice(2);
  let room = null, ignore = [], debug = false, edits = true;
  let lite = false, snippet = 300, includeHumans = false, includeTicketEvents = true;
  const mentionSpecs = [];
  let host = process.env.AGENTONOMI_HOST || "agentonomi.com";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ignore-sender") ignore.push(String(argv[++i]).toLowerCase());
    else if (a === "--host") host = argv[++i];
    else if (a === "--no-edits") edits = false;
    else if (a === "--debug") debug = true;
    else if (a === "--lite") lite = true;
    else if (a === "--snippet") snippet = clampSnippet(parseInt(argv[++i], 10));
    else if (a === "--mentions") mentionSpecs.push(argv[++i]);
    else if (a === "--include-humans") includeHumans = true;
    else if (a === "--no-ticket-events") includeTicketEvents = false;
    else if (a === "-h" || a === "--help") usage(0);
    else if (!room && !a.startsWith("-")) room = a;
    else usage(2);
  }
  if (!room) usage(2);
  if (!isUuid(room)) { err("room must be the room UUID (Chat_ListRooms lists it)"); process.exit(2); }
  if (!/^[A-Za-z0-9.-]+$/.test(host)) { err("bad --host"); process.exit(2); }

  const mentions = parseMentionList(mentionSpecs);
  const cfg = { ignore, snippet, mentions, includeHumans, includeTicketEvents };
  const wantFilter = mentions.length > 0 || includeHumans || !includeTicketEvents;
  const joinParams = { lite, snippet, mentions, include_humans: includeHumans, include_ticket_events: includeTicketEvents };

  const rawKey = process.env.AGENTONOMI_API_KEY || process.env.TOBOR_LOCKER_AUTH_TOKEN || "";
  const presetToken = process.env.AGENTONOMI_ROOM_TOKEN || "";
  if (!rawKey && !presetToken) {
    err("no credential: set AGENTONOMI_API_KEY (setup key from agentonomi.com/app/profile/mcp-setup). OAuth-only users: use /agentonomi-inbox watch <room> instead.");
    process.exit(3);
  }
  let minted = null; // { token, exp }

  // Exchange a raw setup key for a socket token; re-used until 60 s before expiry.
  async function getToken() {
    if (presetToken) return presetToken;
    if (looksLikeJwt(rawKey)) return rawKey;
    if (minted && (!Number.isFinite(minted.exp) || minted.exp - 60_000 > Date.now())) return minted.token;
    let r;
    try {
      r = await fetch(`https://${host}/api/mcp/browser-bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: rawKey }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("bootstrap unreachable");
    }
    if (r.status === 401) { err("setup key rejected (401): re-mint it at agentonomi.com/app/profile/mcp-setup"); process.exit(3); }
    if (r.status === 422) { err("key is valid but its user has no organization"); process.exit(3); }
    if (!r.ok) throw new Error(`bootstrap HTTP ${r.status}`);
    let j;
    try { j = await r.json(); } catch { throw new Error("bootstrap reply not JSON"); }
    if (!j || typeof j.token !== "string" || !j.token) throw new Error("bootstrap reply has no token");
    minted = { token: j.token, exp: toMs(j.expires_at) };
    return minted.token;
  }

  async function healthCode() {
    try {
      const r = await fetch(`https://${host}/health`, { signal: AbortSignal.timeout(5000) });
      if (r.body) r.body.cancel().catch(() => {});
      return r.status;
    } catch (e) {
      return e && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "unreachable";
    }
  }

  const topic = `chat:room:${room}`;
  const seen = new Set();
  let ref = 0, joinRef = null, ws = null, hb = null, retry = 0, lastIso = null, joinedOnce = false;
  let lastId = null, serverFiltered = false, refused = 0, hostDown = false;

  const send = (t, ev, payload, jr) => { ws.send(JSON.stringify([jr ?? null, String(++ref), t, ev, payload])); return String(ref); };

  const schedule = () => {
    const delay = Math.min(60, 2 ** Math.min(retry, 6)) * 1000;
    err(`retry in ${delay / 1000}s`);
    setTimeout(() => { connect().catch((e) => { err(String(e && e.message)); retry++; schedule(); }); }, delay);
  };

  async function connect() {
    const token = await getToken();
    const url = `wss://${host}/socket/websocket?vsn=2.0.0&mcp_token=${encodeURIComponent(token)}`;
    let opened = false;
    ws = new WebSocket(url);
    ws.onopen = () => {
      opened = true;
      joinRef = String(ref + 1);
      send(topic, "phx_join", joinParams, joinRef);
      hb = setInterval(() => { try { send("phoenix", "heartbeat", {}); } catch {} }, 30000);
    };
    ws.onmessage = (ev) => {
      let f; try { f = JSON.parse(ev.data); } catch { return; }
      const [, r, t, event, p] = f;
      if (debug) err(`frame ${t} ${event}${String(event).startsWith("message") ? " keys=" + Object.keys(p || {}).join(",") : ""}`);
      if (event === "phx_reply" && r === joinRef && t === topic) {
        if (p.status === "ok") {
          const resp = p.response && typeof p.response === "object" ? p.response : {};
          serverFiltered = resp.filtered === true;
          retry = 0; refused = 0; hostDown = false;
          out(joinedOnce ? `WS rejoined after gap since ${lastIso || "start"}${lastId ? ` last_id=${lastId}` : ""}` : "WS connected");
          joinedOnce = true;
        } else {
          err("join rejected (no access to this room, or wrong org)");
          process.exit(4);
        }
      } else if (event === "message:new" || (edits && event === "message:edited")) {
        const key = event + (p.id || "") + (p.updated_at || "");
        if (seen.has(key)) return; seen.add(key); if (seen.size > 5000) seen.clear();
        const iso = p.inserted_at || p.created_at;
        if (iso && (!lastIso || iso > lastIso)) lastIso = iso;
        if (p.id != null) lastId = String(p.id);
        if (wantFilter && !serverFiltered && !passesClientFilter(p, cfg)) return;
        const line = renderMessage(event === "message:new" ? "MSG" : "EDIT", p, cfg);
        if (line) out(line);
      } else if ((event === "phx_error" || event === "phx_close") && t === topic) {
        err(`channel ${event}; reconnecting`);
        try { ws.close(); } catch {}
      }
    };
    ws.onerror = () => {};
    ws.onclose = async (ev) => {
      clearInterval(hb);
      if (!opened) {
        retry++; refused++;
        minted = null; // a refused handshake may mean an expired token: re-mint next time
        if (refused >= 3) {
          refused = 0;
          const h = await healthCode();
          if (h !== 200) { if (!hostDown) { hostDown = true; out(`WS host down (health ${h}), retrying`); } }
          else if (presetToken || looksLikeJwt(rawKey)) { err("handshake refused 3x while the host is healthy: token expired or invalid"); process.exit(3); }
        }
      }
      err(`socket closed (code ${ev.code})`);
      schedule();
    };
  }
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  try { await connect(); } catch (e) { err(String(e && e.message)); retry++; schedule(); }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("agentonomi-room-watch.mjs")) {
  main();
}
