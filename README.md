# 🎅 Secret Santa Telegram bot

TypeScript + [grammY](https://grammy.dev). No NestJS: it's one small bot, and a
framework built around modules and DI would only add boilerplate.

## How it works

**In the group**
1. Add the bot to a group. It posts a short intro. Then send `/santa`; whoever sends it becomes the organizer.
2. Add people in any of these ways:
   - they tap **🙋 I'm in** themselves;
   - the organizer (or any group admin) taps **👥 Pick members** and ticks people;
   - the organizer replies to someone's message with `/addsanta`, or sends
     `/addsanta @alice @bob`. Sending `/addsanta` alone (for example, picking it from
     the command menu) opens a reply box, and the bot waits for you to tag people.
     `/removesanta` works the same way.

   The organizer is whoever sent `/santa` first. Group admins can also manage the game.
3. The organizer taps **🎲 Draw** (3 people minimum). The group only sees “draw done”
   and a button that opens the bot's private chat.

**In a private chat with the bot**
- **🎁 Who am I gifting?** shows your person and their wishlist.
- **📝 My wishlist / ➕ Add wishes**: after tapping *Add wishes*, every message becomes an
  item until you tap **Done** (or send `/done`). One message can hold several items, one per
  line; list markers such as `-`, `•` and `1.` are removed. Adding mode ends on its own after
  15 minutes of inactivity. `/add socks, size 42` adds an item straight away. Tap ❌ to remove an item.
- If your giftee changes their wishlist after the draw, you get one notification about 2 minutes after their last change, so 10 new items mean one message, not ten.
- **Several groups:** each group has its own game, draw and wishlists. The same person in
  two groups has two separate wishlists and may get different giftees. In the private chat
  they pick the group (**🔁 Switch group**), and the button in a group's message opens that group's game.

**Privacy rules**
- You see only your own giftee, never anyone else's assignment.
- Your wishlist is visible to you and your Secret Santa, and nobody else. You never learn who your Santa is.
- `/cancelsanta` deletes the game, its assignments and all its wishlists.

## Encryption

All data lives in one SQLite table `kv(k, v)`:

| column | content |
|---|---|
| `k` | `HMAC-SHA256(namespace + ids)`: Telegram IDs can't be recovered from it |
| `v` | `AES-256-GCM(JSON)` with a random IV, authenticated with `k` as AAD (rows can't be swapped) |

Two subkeys (encryption and HMAC) are derived with HKDF from `SECRET_KEY`. The DB file
holds no readable names, usernames, IDs, group titles, wishlists or assignments
(`test/core.test.ts` checks this). Logs never print message contents.

> ⚠️ If you lose `SECRET_KEY`, the data is gone for good. If it leaks, all of the data can be read.
> Keep it out of git; `.env` is already in `.gitignore`.

Data is decrypted only in memory while the bot is running. Telegram's servers still see
the messages, as they do for every bot; nothing can stop that.

## Telegram limitation: “select users from the group”

The Bot API **has no way to list a group's members**, so the bot builds the list
itself from:
- people who send messages in the group,
- people who join or leave,
- group admins (loaded when `/santa` runs).

The picker can only show those people. To add someone who's missing:
- reply to any message of theirs with `/addsanta` (always works), or
- mention them by picking them from Telegram's @ suggestion list. For people without a
  username this always works. A typed `@username` only works if the bot has already seen
  that person, because the Bot API can't look users up by username.
- or they tap **I'm in** themselves.

To let the bot see all messages and joins, do **one** of these:
- make the bot a **group admin** (recommended; it also gets `chat_member` updates), or
- in @BotFather: `/setprivacy` → *Disable*. Then remove the bot and add it to the group again.

## Setup

Requires Node ≥ 22.13 (it uses the built-in `node:sqlite`, so there are no native deps).

```bash
npm install
cp .env.example .env
npm run gen-key        # paste into SECRET_KEY
# put the @BotFather token into BOT_TOKEN
npm run dev            # watch mode
```

Production:

```bash
npm run build && npm start
```

Tests: `npm test`.

## Layout

```
src/
  crypto.ts   AES-GCM + HMAC keys (HKDF from SECRET_KEY), secure shuffle
  store.ts    encrypted KV store on node:sqlite
  repo.ts     domain model: chats, games, users, wishlists, draw
  group.ts    group handlers: /santa, join, member picker, /addsanta, draw, cancel
  targets.ts  works out who /addsanta and /removesanta refer to
  private.ts  private-chat handlers: giftee, wishlist
  index.ts    wiring and startup
```
