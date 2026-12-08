import { Composer, InlineKeyboard, type Api, type Context } from "grammy";
import {
  MAX_ITEM_LEN,
  MAX_ITEMS,
  type Game,
  type Repo,
  type WishItem,
} from "./repo.js";
import { esc, label, parseItems, short } from "./util.js";

/** Adding mode ends by itself after this much inactivity. */
const ADDING_TIMEOUT_MS = 15 * 60_000;
/** Wait this long after the last wishlist change before pinging the Santa. */
const NOTIFY_DELAY_MS = 2 * 60_000;

/**
 * Handlers for private chats. Every handler re-checks that the user is a
 * participant of the game in the callback data, and only ever shows:
 *   - the user's own wishlist, and
 *   - the wishlist of the person *they* are gifting.
 */
export function privateHandlers(repo: Repo): Composer<Context> {
  const c = new Composer<Context>();
  const p = c.chatType("private");

  p.command("start", async (ctx) => {
    const games = repo.userGames(ctx.from.id);
    const payload = ctx.match.trim();
    if (payload) {
      const g = games.find((x) => x.id === payload);
      if (g) return selectAndShow(ctx.api, repo, ctx.from.id, g);
    }
    await showHome(ctx.api, repo, ctx.from.id, games);
  });

  p.command(["menu", "groups"], async (ctx) => {
    await showHome(
      ctx.api,
      repo,
      ctx.from.id,
      repo.userGames(ctx.from.id),
      true,
    );
  });

  p.command("help", (ctx) => ctx.reply(PRIVATE_HELP, { parse_mode: "HTML" }));

  p.command(["done", "cancel"], async (ctx) => {
    const gid = stopAdding(repo, ctx.from.id);
    const game = gid ? participantGame(repo, ctx.from.id, gid) : undefined;
    if (game) await showMyList(ctx, repo, game, false);
    else await ctx.reply("OK.");
  });

  // /add <text>  — add to the currently selected game's wishlist
  p.command("add", async (ctx) => {
    const game = currentGame(repo, ctx.from.id);
    if (!game)
      return showHome(
        ctx.api,
        repo,
        ctx.from.id,
        repo.userGames(ctx.from.id),
        true,
      );
    const items = parseItems(ctx.match);
    if (!items.length) return startAdding(ctx, repo, game);
    await addItems(ctx, repo, game, items, false);
  });

  // sg:<gid> select game
  p.callbackQuery(/^sg:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (!game)
      return showHome(
        ctx.api,
        repo,
        ctx.from.id,
        repo.userGames(ctx.from.id),
        true,
      );
    await selectAndShow(ctx.api, repo, ctx.from.id, game);
  });

  // sw  switch game
  p.callbackQuery("sw", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showHome(
      ctx.api,
      repo,
      ctx.from.id,
      repo.userGames(ctx.from.id),
      true,
    );
  });

  // mn:<gid>  game menu
  p.callbackQuery(/^mn:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (game) await sendMenu(ctx.api, repo, ctx.from.id, game);
  });

  // gf:<gid>  who am I gifting + their wishlist
  p.callbackQuery(/^gf:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    if (!game) return ctx.answerCallbackQuery({ text: "Game not found." });
    const receiver = repo.receiverOf(game, ctx.from.id);
    if (!receiver)
      return ctx.answerCallbackQuery({
        text: "The draw hasn't happened yet.",
        show_alert: true,
      });
    await ctx.answerCallbackQuery();
    const items = repo.getWishlist(game.id, receiver.id);
    const text = [
      `🎁 In <b>${esc(game.chatTitle)}</b> you are Secret Santa for:`,
      "",
      `<b>${label(receiver)}</b>`,
      "",
      `<b>Their wishlist:</b>`,
      formatList(
        items,
        "<i>empty for now — I'll let you know when they add something</i>",
      ),
    ].join("\n");
    await ctx.reply(text, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("« Menu", `mn:${game.id}`),
    });
  });

  // wl:<gid>  my wishlist
  p.callbackQuery(/^wl:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (game) await showMyList(ctx, repo, game, false);
  });

  // wa:<gid>  enter adding mode: every message becomes item(s) until Done
  p.callbackQuery(/^wa:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (game) await startAdding(ctx, repo, game);
  });

  // wd:<gid>  leave adding mode
  p.callbackQuery(/^wd:(.+)$/, async (ctx) => {
    stopAdding(repo, ctx.from.id);
    await ctx.answerCallbackQuery({ text: "Saved ✅" });
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    if (game) await showMyList(ctx, repo, game, false);
  });

  // wq:<gid>:<itemId>  tapped an item: ask before deleting
  p.callbackQuery(/^wq:([^:]+):(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    if (!game) return ctx.answerCallbackQuery({ text: "Game not found." });
    const item = repo
      .getWishlist(game.id, ctx.from.id)
      .find((i) => i.id === ctx.match[2]);
    await ctx.answerCallbackQuery();
    if (!item) return showMyList(ctx, repo, game, true);
    const kb = new InlineKeyboard()
      .text("🗑 Delete", `wr:${game.id}:${item.id}`)
      .text("« Keep it", `wk:${game.id}`);
    try {
      await ctx.editMessageText(
        `Delete this item from your wishlist?\n\n<b>${esc(item.text)}</b>`,
        {
          parse_mode: "HTML",
          reply_markup: kb,
        },
      );
    } catch {
      /* not modified */
    }
  });

  // wk:<gid>  "Keep it": back to the list
  p.callbackQuery(/^wk:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (game) await showMyList(ctx, repo, game, true);
  });

  // wr:<gid>:<itemId>  confirmed: remove item
  p.callbackQuery(/^wr:([^:]+):(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    if (!game) return ctx.answerCallbackQuery({ text: "Game not found." });
    repo.removeWish(game.id, ctx.from.id, ctx.match[2]!);
    await ctx.answerCallbackQuery({ text: "Removed." });
    await showMyList(ctx, repo, game, true);
    notifyGiver(ctx.api, repo, game.id, ctx.from.id);
  });

  // Free text while in adding mode: each line becomes an item.
  p.on("message:text", async (ctx) => {
    const u = repo.getUser(ctx.from.id);
    const fresh =
      u.awaitingItemFor &&
      Date.now() - (u.awaitingSince ?? 0) < ADDING_TIMEOUT_MS;
    const game = fresh
      ? participantGame(repo, ctx.from.id, u.awaitingItemFor!)
      : undefined;
    if (!game) {
      if (u.awaitingItemFor) stopAdding(repo, ctx.from.id);
      return showHome(
        ctx.api,
        repo,
        ctx.from.id,
        repo.userGames(ctx.from.id),
        true,
      );
    }
    u.awaitingSince = Date.now();
    repo.saveUser(ctx.from.id, u);
    await addItems(ctx, repo, game, parseItems(ctx.message.text), true);
  });

  return c;
}

// ---------------------------------------------------------------------------

const PRIVATE_HELP = [
  "<b>🎅 Secret Santa — private menu</b>",
  "",
  "/menu — your Secret Santa games",
  "/add — start adding wishes: send them one by one or several lines at once, then /done",
  "/add &lt;item&gt; — add one item right away (several lines = several items)",
  "/done — stop adding",
  "",
  "Only you can see who you're gifting. Your wishlist is visible only to you and your Secret Santa.",
].join("\n");

function participantGame(
  repo: Repo,
  userId: number,
  gid: string,
): Game | undefined {
  const g = repo.getGame(gid);
  return g && g.participants.some((p) => p.id === userId) ? g : undefined;
}

function currentGame(repo: Repo, userId: number): Game | undefined {
  const games = repo.userGames(userId);
  const u = repo.getUser(userId);
  return (
    games.find((g) => g.id === u.currentGameId) ??
    (games.length === 1 ? games[0] : undefined)
  );
}

async function startAdding(
  ctx: Context,
  repo: Repo,
  game: Game,
): Promise<void> {
  const userId = ctx.from!.id;
  const u = repo.getUser(userId);
  u.awaitingItemFor = game.id;
  u.awaitingSince = Date.now();
  u.currentGameId = game.id;
  repo.saveUser(userId, u);
  await ctx.reply(
    "✍️ Send me your wishes. Each message is an item, or put several in one message, one per line. " +
      "Links, sizes and colors all help.\n\nTap <b>Done</b> (or /done) when you're finished.",
    { parse_mode: "HTML", reply_markup: doneKeyboard(game.id) },
  );
}

/** Leaves adding mode; returns the game it was for. */
function stopAdding(repo: Repo, userId: number): string | undefined {
  const u = repo.getUser(userId);
  const gid = u.awaitingItemFor;
  delete u.awaitingItemFor;
  delete u.awaitingSince;
  repo.saveUser(userId, u);
  return gid;
}

function doneKeyboard(gid: string): InlineKeyboard {
  return new InlineKeyboard().text("✔ Done", `wd:${gid}`);
}

function formatList(items: WishItem[], empty: string): string {
  return items.length
    ? items.map((i, n) => `${n + 1}. ${esc(i.text)}`).join("\n")
    : empty;
}

async function selectAndShow(
  api: Api,
  repo: Repo,
  userId: number,
  game: Game,
): Promise<void> {
  const u = repo.getUser(userId);
  u.currentGameId = game.id;
  repo.saveUser(userId, u);
  await sendMenu(api, repo, userId, game);
}

async function showHome(
  api: Api,
  repo: Repo,
  userId: number,
  games: Game[],
  forceList = false,
) {
  if (games.length === 0) {
    await api.sendMessage(
      userId,
      "👋 Hi! You're not in any Secret Santa yet.\n\n" +
        "Add me to a group and send /santa there, or ask the organizer to add you.",
    );
    return;
  }
  if (games.length === 1 && !forceList)
    return selectAndShow(api, repo, userId, games[0]!);
  if (games.length === 1) return sendMenu(api, repo, userId, games[0]!);
  const kb = new InlineKeyboard();
  for (const g of games)
    kb.text(`🎄 ${short(g.chatTitle, 40)}`, `sg:${g.id}`).row();
  await api.sendMessage(userId, "You're in several Secret Santas. Pick one:", {
    reply_markup: kb,
  });
}

/** Sends the per-game menu to a user's private chat. */
export async function sendMenu(
  api: Api,
  repo: Repo,
  userId: number,
  game: Game,
  header?: string,
) {
  const drawn = game.status === "drawn";
  const kb = new InlineKeyboard();
  if (drawn) kb.text("🎁 Who am I gifting?", `gf:${game.id}`).row();
  kb.text("📝 My wishlist", `wl:${game.id}`)
    .text("➕ Add wishes", `wa:${game.id}`)
    .row();
  if (repo.getUser(userId).gameIds.length > 1) kb.text("🔁 Switch group", "sw");

  const lines = [];
  if (header) lines.push(header, "");
  lines.push(`🎄 <b>${esc(game.chatTitle)}</b>`);
  lines.push(
    drawn
      ? "The draw is done — tap below to see who you're gifting."
      : `Waiting for the draw (${game.participants.length} participants so far). ` +
          "Meanwhile, fill in your wishlist!",
  );
  await api.sendMessage(userId, lines.join("\n"), {
    parse_mode: "HTML",
    reply_markup: kb,
  });
}

async function showMyList(ctx: Context, repo: Repo, game: Game, edit: boolean) {
  const userId = ctx.from!.id;
  const items = repo.getWishlist(game.id, userId);
  const kb = new InlineKeyboard();
  // One button per item; tapping it asks before deleting.
  for (const i of items)
    kb.text(short(i.text, 40), `wq:${game.id}:${i.id}`).row();
  kb.text("➕ Add wishes", `wa:${game.id}`).text("« Menu", `mn:${game.id}`);
  const text = [
    `📝 <b>Your wishlist</b> — ${esc(game.chatTitle)}`,
    "<i>Only your Secret Santa can see it.\n\nTap an item to delete it.</i>",
    "",
    formatList(items, "<i>empty</i>"),
  ].join("\n");
  if (edit) {
    try {
      return void (await ctx.editMessageText(text, {
        parse_mode: "HTML",
        reply_markup: kb,
      }));
    } catch {
      /* fall through to a new message */
    }
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

/**
 * Adds items and confirms. In adding mode (`adding`), the reply is short and
 * offers Done; otherwise it shows the full list.
 */
async function addItems(
  ctx: Context,
  repo: Repo,
  game: Game,
  items: string[],
  adding: boolean,
) {
  if (!items.length)
    return void (await ctx.reply("That message has no items in it."));
  const userId = ctx.from!.id;
  const { added, skipped, total } = repo.addWishes(game.id, userId, items);
  const trimmed = items.some((t) => t.length > MAX_ITEM_LEN);

  if (added.length) notifyGiver(ctx.api, repo, game.id, userId);
  if (!adding) return showMyList(ctx, repo, game, false);

  const lines: string[] = [];
  if (added.length === 1) lines.push(`✅ Added: ${esc(added[0]!.text)}`);
  else if (added.length > 1)
    lines.push(
      `✅ Added ${added.length}:`,
      ...added.map((i) => `• ${esc(i.text)}`),
    );
  if (trimmed)
    lines.push(
      `<i>Items are limited to ${MAX_ITEM_LEN} characters, so I shortened the long ones.</i>`,
    );
  if (skipped) {
    lines.push(
      `⚠️ Your wishlist is full (${MAX_ITEMS} items), so ${skipped} item(s) weren't added.`,
    );
    stopAdding(repo, userId);
    return void (await ctx
      .reply(lines.join("\n"), { parse_mode: "HTML" })
      .then(() => showMyList(ctx, repo, game, false)));
  }
  lines.push(
    "",
    `<i>${total} item(s) in your wishlist. Send more, or tap Done.</i>`,
  );
  await ctx.reply(lines.join("\n"), {
    parse_mode: "HTML",
    reply_markup: doneKeyboard(game.id),
  });
}

/**
 * Pings the Secret Santa of `receiverId` that their giftee's wishlist changed,
 * without telling the receiver anything. Changes are batched: the ping goes
 * out NOTIFY_DELAY_MS after the last change, so adding 10 items = 1 message.
 * (Pending pings live in memory only and are lost on restart.)
 */
const pendingNotify = new Map<string, NodeJS.Timeout>();

function notifyGiver(
  api: Api,
  repo: Repo,
  gameId: string,
  receiverId: number,
): void {
  const key = `${gameId}:${receiverId}`;
  clearTimeout(pendingNotify.get(key));
  pendingNotify.set(
    key,
    setTimeout(async () => {
      pendingNotify.delete(key);
      const game = repo.getGame(gameId);
      if (game?.status !== "drawn") return;
      const giver = repo.giverOf(game, receiverId);
      if (giver === undefined) return;
      try {
        await api.sendMessage(
          giver,
          `🔔 Your giftee in <b>${esc(game.chatTitle)}</b> updated their wishlist.`,
          {
            parse_mode: "HTML",
            reply_markup: new InlineKeyboard().text(
              "🎁 Show it",
              `gf:${game.id}`,
            ),
          },
        );
      } catch {
        /* giver hasn't started the bot */
      }
    }, NOTIFY_DELAY_MS).unref(),
  );
}
