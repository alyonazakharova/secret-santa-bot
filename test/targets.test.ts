import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "grammy/types";
import { resolveTargets } from "../src/targets.ts";

const me = { id: 999, username: "SantaBot" };
const known = [
  { id: 1, name: "Alice", username: "alice" },
  { id: 2, name: "Bob" },
];

// Builds a group message with entities computed from the text.
function msg(text: string, extra: Partial<Message> = {}, textMentions: Record<string, number> = {}): Message {
  const entities: NonNullable<Message["entities"]> = [];
  const cmd = text.match(/^\/\S+/);
  if (cmd) entities.push({ type: "bot_command", offset: 0, length: cmd[0].length });
  for (const m of text.matchAll(/@\w+/g)) {
    entities.push({ type: "mention", offset: m.index!, length: m[0].length });
  }
  for (const [name, id] of Object.entries(textMentions)) {
    entities.push({
      type: "text_mention",
      offset: text.indexOf(name),
      length: name.length,
      user: { id, is_bot: false, first_name: name },
    });
  }
  return {
    message_id: 1,
    date: 0,
    chat: { id: -1, type: "supergroup", title: "G" },
    from: { id: 10, is_bot: false, first_name: "Org" },
    text,
    entities,
    ...extra,
  } as Message;
}

const ids = (r: ReturnType<typeof resolveTargets>) => r.found.map((m) => m.id).sort();

test("reply target", () => {
  const reply = msg("hi", { from: { id: 42, is_bot: false, first_name: "Zed", username: "zed" } });
  const r = resolveTargets(msg("/addsanta", { reply_to_message: reply as any }), known, me);
  assert.deepEqual(ids(r), [42]);
  assert.deepEqual(r.problems, []);
});

test("known @username (case-insensitive), unknown one reported, bot itself ignored", () => {
  const r = resolveTargets(msg("/addsanta @ALICE @ghost @santabot"), known, me);
  assert.deepEqual(ids(r), [1]);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0]!, /@ghost/);
});

test("text_mention resolves users without usernames, duplicates collapse", () => {
  const reply = msg("x", { from: { id: 2, is_bot: false, first_name: "Bob" } });
  const r = resolveTargets(
    msg("/addsanta Bob Carol", { reply_to_message: reply as any }, { Bob: 2, Carol: 3 }),
    known,
    me,
  );
  assert.deepEqual(ids(r), [2, 3]);
});

test("replying to a bot or a channel post is reported, not added", () => {
  const botReply = msg("panel", { from: { id: 999, is_bot: true, first_name: "Santa" } });
  assert.deepEqual(resolveTargets(msg("/addsanta", { reply_to_message: botReply as any }), known, me).found, []);
  const chanReply = msg("x", { sender_chat: { id: -5, type: "channel", title: "C" } });
  const r = resolveTargets(msg("/addsanta", { reply_to_message: chanReply as any }), known, me);
  assert.deepEqual(r.found, []);
  assert.equal(r.problems.length, 1);
});

test("forum topic header reply is ignored", () => {
  const header = msg("", { forum_topic_created: { name: "t", icon_color: 0 } } as any);
  const r = resolveTargets(msg("/addsanta", { reply_to_message: header as any }), known, me);
  assert.deepEqual(r, { found: [], problems: [] });
});

test("reply to the bot's own prompt is ignored when its id is given", () => {
  const prompt = msg("Who should I add?", { message_id: 77, from: { id: 999, is_bot: true, first_name: "Santa" } });
  const r = resolveTargets(msg("@alice", { reply_to_message: prompt as any }), known, me, 77);
  assert.deepEqual(ids(r), [1]);
  assert.deepEqual(r.problems, []);
});
