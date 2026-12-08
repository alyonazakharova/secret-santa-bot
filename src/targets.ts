import type { Message } from "grammy/types";
import type { Member } from "./repo.js";
import { toMember } from "./util.js";

export interface Targets {
  found: Member[];
  /** @usernames we couldn't map to a user, or other reasons, for the reply. */
  problems: string[];
}

/**
 * Works out who a command like `/addsanta` refers to:
 *  - the author of the replied-to message (always resolvable),
 *  - text_mention entities (users without a username picked from the @ list:
 *    Telegram includes the full user, so always resolvable),
 *  - plain @username mentions, matched against members the bot has seen.
 *    The Bot API cannot look users up by username, so unknown ones fail.
 */
export function resolveTargets(
  msg: Message,
  known: readonly Member[],
  me: { id: number; username?: string },
  /** A bot prompt the message replies to: don't treat that reply as a target. */
  ignoreReplyTo?: number,
): Targets {
  const byId = new Map<number, Member>();
  const problems: string[] = [];
  const add = (m: Member) => byId.set(m.id, m);

  const reply = msg.reply_to_message;
  // In forum topics every message "replies" to the topic header; ignore that.
  if (reply && !reply.forum_topic_created && reply.message_id !== ignoreReplyTo) {
    if (reply.sender_chat) problems.push("the replied message was sent on behalf of a channel/group");
    else if (reply.from && !reply.from.is_bot) add(toMember(reply.from));
    else if (reply.from?.is_bot) problems.push("bots can't take part");
  }

  const text = msg.text ?? "";
  for (const e of msg.entities ?? []) {
    if (e.type === "text_mention") {
      if (!e.user.is_bot) add(toMember(e.user));
    } else if (e.type === "mention") {
      const handle = text.slice(e.offset + 1, e.offset + e.length); // drop '@'
      if (handle.toLowerCase() === me.username?.toLowerCase()) continue;
      const m = known.find((k) => k.username?.toLowerCase() === handle.toLowerCase());
      if (m) add(m);
      else problems.push(`@${handle} — I haven't seen them in this chat yet`);
    }
  }

  return { found: [...byId.values()], problems };
}
