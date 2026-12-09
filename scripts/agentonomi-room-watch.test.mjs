// node --test scripts/agentonomi-room-watch.test.mjs  (pure helpers of agentonomi-room-watch)
import test from "node:test";
import assert from "node:assert/strict";
import {
  clampSnippet, compactTicket, isUuid, looksLikeJwt, mentionTokens, messageBody,
  oneLine, parseMentionList, passesClientFilter, renderMessage, senderIsHuman, toMs,
} from "./agentonomi-room-watch.mjs";

const cfg = { ignore: [], snippet: 300, mentions: [], includeHumans: false, includeTicketEvents: true };

test("toMs accepts seconds, ms and ISO", () => {
  assert.equal(toMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(toMs(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(toMs("2026-12-09T00:00:00Z"), Date.parse("2026-12-09T00:00:00Z"));
  assert.ok(Number.isNaN(toMs(null)));
});

test("snippet clamp and mention parsing", () => {
  assert.equal(clampSnippet(5), 80);
  assert.equal(clampSnippet(5000), 1000);
  assert.equal(clampSnippet(NaN), 300);
  assert.deepEqual(parseMentionList(["@A,b", "a"]), ["a", "b"]);
  assert.deepEqual([...mentionTokens("hi @Bot @botany")], ["bot", "botany"]);
});

test("client filter: mentions, @everyone, humans, ticket events", () => {
  const f = { ...cfg, mentions: ["bot"] };
  assert.equal(passesClientFilter({ content: "hey @bot" }, f), true);
  assert.equal(passesClientFilter({ content: "hey @botany" }, f), false);
  assert.equal(passesClientFilter({ content: "@everyone" }, f), true);
  assert.equal(passesClientFilter({ content: "x", sender_profile: { kind: "human" } }, { ...cfg, includeHumans: true }), true);
  assert.equal(passesClientFilter({ kind: "ticket_event", content: "{}" }, { ...cfg, includeTicketEvents: false }), false);
  assert.equal(senderIsHuman({ sender_kind: "user" }), true);
});

test("one output line per message, control characters cannot forge lines", () => {
  const line = renderMessage("MSG", { id: "1", content: "a\nMSG fake line\u0007", sender: "alice", created_at: "T" }, cfg);
  assert.equal(line.split("\n").length, 1);
  assert.equal(oneLine("a\r\nb\u0000c"), "a b c");
  assert.equal(renderMessage("MSG", { id: "1", content: "x", sender: "alice" }, { ...cfg, ignore: ["alice"] }), null);
  assert.equal(messageBody({ content: "y".repeat(400) }, 100).endsWith("…(+300 chars)"), true);
  assert.equal(compactTicket({ content: JSON.stringify({ ticket: { key: "A-1" }, event: "moved" }) }), "ticket A-1 moved");
});

test("credential and room shape checks", () => {
  assert.equal(looksLikeJwt("aaa.bbb.ccc"), true);
  assert.equal(looksLikeJwt("raw-setup-key"), false);
  assert.equal(isUuid("67c1e6df-ec8a-4b2d-aebd-8ed0b6ca4768"), true);
  assert.equal(isUuid("hologram-smoke"), false);
});
