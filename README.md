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

   To remove someone, untick them in **Pick members** or use `/removesanta`.

3. The organizer taps **🎲 Draw** (3 people minimum). The bot locks the participant list and
   posts a lock-in message; about 20 seconds later the draw is done (see
   [Verifiable draw](#verifiable-draw)). The group only sees “draw done” and a button that
   opens the bot's private chat. After that the participant list can't change.
4. After the gift exchange, the organizer can tap **🔓 Reveal & prove the draw** (or send
   `/reveal`). The bot posts who gifted whom and a `proof.json` anyone can check.

**Who can manage a game:** the organizer (whoever sent `/santa` first, admin or not) and
any group admin or owner. That covers Pick members, `/addsanta`, `/removesanta`, Draw and
Cancel and Reveal. Anyone can tap **I'm in** to join or leave. Admins posting anonymously are asked to
post as themselves, because the bot can't tell who they are.

**The draw** puts participants in one random circle, where each person gifts the next.
Nobody can draw themselves, and nobody ends up paired back with their own Santa (A→B and B→A).

**In a private chat with the bot**

- **🎁 Who am I gifting?** shows your person and their wishlist.
- **📝 My wishlist / ➕ Add wishes**: after tapping _Add wishes_, every message becomes an
  item until you tap **Done** (or send `/done`). One message can hold several items, one per
  line; list markers such as `-`, `•` and `1.` are removed. Adding mode ends on its own after
  15 minutes of inactivity. `/add socks, size 42` adds an item straight away. Each item is
  a button; tap it and confirm to delete it. Up to 30 items, each up to 300 characters.
- If your giftee changes their wishlist after the draw, you get one notification about
  2 minutes after their last change, so 10 new items mean one message, not ten. Pending
  notifications are kept in memory, so a restart within those 2 minutes drops them.
- **Several groups:** each group has its own game, draw and wishlists. The same person in
  two groups has two separate wishlists and may get different giftees. In the private chat
  they pick the group (**🔁 Switch group**), and the button in a group's message opens that group's game.

**Commands**

| where   | command                     | what it does                                      |
| ------- | --------------------------- | ------------------------------------------------- |
| group   | `/santa`                    | start a game, or show the current one again       |
| group   | `/addsanta`, `/removesanta` | add or remove people (reply to them, or tag them) |
| group   | `/reveal`                   | after the exchange: who gifted whom, plus proof   |
| group   | `/cancelsanta`              | cancel the game and delete all its data           |
| private | `/menu`                     | your games and the menu for each                  |
| private | `/add [item]`               | add an item, or turn on adding mode               |
| private | `/done`                     | turn off adding mode                              |
| both    | `/help`                     | how it works                                      |

**Privacy rules**

- You see only your own giftee, never anyone else's assignment.
- Your wishlist is visible to you and your Secret Santa, and nobody else. You never learn who your Santa is.
- `/cancelsanta` deletes the game, its assignments and all its wishlists.

## Verifiable draw

Nobody can steer the draw, including whoever runs the bot, and after the party anyone can
prove that. It works like this:

1. **Lock-in.** When the organizer taps Draw, the bot picks a secret random value (the
   *salt*) and posts a **commitment** in the group: the SHA-256 hash of the salt and the
   sorted participant list. The commitment locks both without revealing anything. The same
   message names a **future round of [drand](https://drand.love)**, a public randomness
   service run by a group of independent organisations that publishes an unpredictable
   number every 3 seconds.
2. **Public randomness.** The bot checks that Telegram dated the lock-in message at least
   3 seconds before that round is published; otherwise it voids the attempt publicly. When
   the round comes out, the draw seed is the SHA-256 of salt + drand's number + participant
   list. A deterministic generator shuffles the participants from that seed into one circle.
3. **Reveal.** `/reveal` posts the salt, who gifted whom, and `proof.json`.
4. **Check.** Anyone can run the verifier:

   ```bash
   npm install
   npm run verify -- proof.json
   ```

   It fetches the drand round itself, checks the salt and participants against the
   commitment, recomputes the draw, and compares it with the published pairs. Then compare
   the commitment it prints with the 🔒 lock-in message in the group.

Why this is fair: the salt was fixed and published (as a hash) before drand's number
existed, and nobody can choose drand's number, so nobody could know or influence the
result. Every lock-in is posted in the group, so redrawing until someone likes the result
would be visible to everyone (attempts are numbered).

What it doesn't do: stop whoever runs the bot from **peeking**. The bot knows the
assignments, so its operator can too. For that, have someone who isn't playing run the bot.

The whole algorithm is in [`src/fairdraw.ts`](src/fairdraw.ts) (about 150 lines, no other
dependencies), and the verifier uses that exact file. If the bot restarts between lock-in
and the drand round, it finishes the draw on startup.

## Encryption

All data lives in one SQLite table `kv(k, v)`:

| column | content                                                                                     |
| ------ | ------------------------------------------------------------------------------------------- |
| `k`    | `HMAC-SHA256(namespace + ids)`: Telegram IDs can't be recovered from it                     |
| `v`    | `AES-256-GCM(JSON)` with a random IV, authenticated with `k` as AAD (rows can't be swapped) |

Two subkeys (encryption and HMAC) are derived with HKDF from `SECRET_KEY`. The DB file
holds no readable names, usernames, IDs, group titles, wishlists or assignments
(`test/core.test.ts` checks this). Logs never print message contents.

> ⚠️ If you lose `SECRET_KEY`, the data is gone for good. If it leaks, all of the data can be read.
> Keep it out of git; `.env` is already in `.gitignore`.

The database is at `DB_PATH` (default `./data/santa.db`). Whoever holds `SECRET_KEY` can
decrypt every row, so the bot's operator can technically see all assignments and wishlists.
The encryption protects a leaked database file, not against the person running the bot.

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

- make the bot a **group admin** (recommended; it also gets `chat_member` updates). It needs
  no special rights. To add it as an admin in one step, open
  `https://t.me/<bot_username>?startgroup=santa&admin=post_messages` and pick the group;
- or in @BotFather: `/setprivacy` → _Disable_. Then remove the bot and add it to the group again.

Even as an admin, the bot only sees people from the moment it joins. Members who were
already there and stay silent remain unknown until they write, tap **I'm in**, or get tagged
with `/addsanta`.

## Setup

Requires Node ≥ 22.13 (it uses the built-in `node:sqlite`, so there are no native deps).

```bash
npm install
cp .env.example .env
npm run gen-key        # paste into SECRET_KEY (not BOT_TOKEN)
# put the @BotFather token (123456789:AA...) into BOT_TOKEN
npm run dev            # watch mode
```

Production:

```bash
npm run build && npm start
```

At startup the bot checks that `BOT_TOKEN` looks like a token and that Telegram accepts
it, and stops with a clear message if not.

Tests: `npm test`.

## Layout

```
src/
  crypto.ts   AES-GCM + HMAC keys (HKDF from SECRET_KEY), secure shuffle
  store.ts    encrypted KV store on node:sqlite
  repo.ts     domain model: chats, games, users, wishlists, draw state
  fairdraw.ts verifiable draw: commitment, drand, seeded shuffle, proof checking
  drawflow.ts lock-in → wait for drand → finish → announce; reveal
  panel.ts    the game panel message in the group
  group.ts    group handlers: /santa, join, member picker, /addsanta, draw, cancel
  targets.ts  works out who /addsanta and /removesanta refer to
  private.ts  private-chat handlers: giftee, wishlist
  util.ts     HTML escaping, display names, wishlist line parsing
  index.ts    wiring and startup
scripts/
  verify.ts   checks a proof.json (npm run verify -- proof.json)
test/         node:test unit tests (crypto, draw, storage, targets, wishlist)
```
