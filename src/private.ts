import { Composer, InlineKeyboard, type Api, type Context } from "grammy";
import { MAX_ITEM_LEN, type Game, type Repo, type WishItem } from "./repo.js";
import { esc, label, short } from "./util.js";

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
    await showHome(ctx.api, repo, ctx.from.id, repo.userGames(ctx.from.id), true);
  });

  p.command("help", (ctx) => ctx.reply(PRIVATE_HELP, { parse_mode: "HTML" }));

  p.command("cancel", async (ctx) => {
    const u = repo.getUser(ctx.from.id);
    delete u.awaitingItemFor;
    repo.saveUser(ctx.from.id, u);
    await ctx.reply("OK, cancelled.");
  });

  // /add <text>  — add to the currently selected game's wishlist
  p.command("add", async (ctx) => {
    const game = currentGame(repo, ctx.from.id);
    if (!game) return showHome(ctx.api, repo, ctx.from.id, repo.userGames(ctx.from.id), true);
    const text = ctx.match.trim();
    if (!text) {
      setAwaiting(repo, ctx.from.id, game.id);
      return void (await ctx.reply("Send me the item you'd like (or /cancel)."));
    }
    await addItem(ctx, repo, game, text);
  });

  // sg:<gid> select game
  p.callbackQuery(/^sg:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (!game) return showHome(ctx.api, repo, ctx.from.id, repo.userGames(ctx.from.id), true);
    await selectAndShow(ctx.api, repo, ctx.from.id, game);
  });

  // sw  switch game
  p.callbackQuery("sw", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showHome(ctx.api, repo, ctx.from.id, repo.userGames(ctx.from.id), true);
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
    if (!receiver) return ctx.answerCallbackQuery({ text: "The draw hasn't happened yet.", show_alert: true });
    await ctx.answerCallbackQuery();
    const items = repo.getWishlist(game.id, receiver.id);
    const text = [
      `🎁 In <b>${esc(game.chatTitle)}</b> you are Secret Santa for:`,
      "",
      `<b>${label(receiver)}</b>`,
      "",
      `<b>Their wishlist:</b>`,
      formatList(items, "<i>empty for now — I'll let you know when they add something</i>"),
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

  // wa:<gid>  add item -> next text message
  p.callbackQuery(/^wa:(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (!game) return;
    setAwaiting(repo, ctx.from.id, game.id);
    await ctx.reply(
      "✍️ Send me the item (one per message — link, size, color, whatever helps). /cancel to stop.",
    );
  });

  // wr:<gid>:<itemId>  remove item
  p.callbackQuery(/^wr:([^:]+):(.+)$/, async (ctx) => {
    const game = participantGame(repo, ctx.from.id, ctx.match[1]!);
    if (!game) return ctx.answerCallbackQuery({ text: "Game not found." });
    repo.removeWish(game.id, ctx.from.id, ctx.match[2]!);
    await ctx.answerCallbackQuery({ text: "Removed." });
    await showMyList(ctx, repo, game, true);
    await notifyGiver(ctx.api, repo, game, ctx.from.id);
  });

  // Free text: wishlist item if we're waiting for one.
  p.on("message:text", async (ctx) => {
    const u = repo.getUser(ctx.from.id);
    const game = u.awaitingItemFor ? participantGame(repo, ctx.from.id, u.awaitingItemFor) : undefined;
    if (!game) {
      return showHome(ctx.api, repo, ctx.from.id, repo.userGames(ctx.from.id), true);
    }
    delete u.awaitingItemFor;
    repo.saveUser(ctx.from.id, u);
    await addItem(ctx, repo, game, ctx.message.text);
  });

  return c;
}

// ---------------------------------------------------------------------------

const PRIVATE_HELP = [
  "<b>🎅 Secret Santa — private menu</b>",
  "",
  "/menu — your Secret Santa games",
  "/add &lt;item&gt; — add something to your wishlist",
  "/cancel — stop adding an item",
  "",
  "Only you can see who you're gifting. Your wishlist is visible only to you and your Secret Santa.",
].join("\n");

function participantGame(repo: Repo, userId: number, gid: string): Game | undefined {
  const g = repo.getGame(gid);
  return g && g.participants.some((p) => p.id === userId) ? g : undefined;
}

function currentGame(repo: Repo, userId: number): Game | undefined {
  const games = repo.userGames(userId);
  const u = repo.getUser(userId);
  return games.find((g) => g.id === u.currentGameId) ?? (games.length === 1 ? games[0] : undefined);
}

function setAwaiting(repo: Repo, userId: number, gid: string): void {
  const u = repo.getUser(userId);
  u.awaitingItemFor = gid;
  u.currentGameId = gid;
  repo.saveUser(userId, u);
}

function formatList(items: WishItem[], empty: string): string {
  return items.length ? items.map((i, n) => `${n + 1}. ${esc(i.text)}`).join("\n") : empty;
}

async function selectAndShow(api: Api, repo: Repo, userId: number, game: Game): Promise<void> {
  const u = repo.getUser(userId);
  u.currentGameId = game.id;
  repo.saveUser(userId, u);
  await sendMenu(api, repo, userId, game);
}

async function showHome(api: Api, repo: Repo, userId: number, games: Game[], forceList = false) {
  if (games.length === 0) {
    await api.sendMessage(
      userId,
      "👋 Hi! You're not in any Secret Santa yet.\n\n" +
        "Add me to a group and send /santa there, or ask the organizer to add you.",
    );
    return;
  }
  if (games.length === 1 && !forceList) return selectAndShow(api, repo, userId, games[0]!);
  if (games.length === 1) return sendMenu(api, repo, userId, games[0]!);
  const kb = new InlineKeyboard();
  for (const g of games) kb.text(`🎄 ${short(g.chatTitle, 40)}`, `sg:${g.id}`).row();
  await api.sendMessage(userId, "You're in several Secret Santas. Pick one:", { reply_markup: kb });
}

/** Sends the per-game menu to a user's private chat. */
export async function sendMenu(api: Api, repo: Repo, userId: number, game: Game, header?: string) {
  const drawn = game.status === "drawn";
  const kb = new InlineKeyboard();
  if (drawn) kb.text("🎁 Who am I gifting?", `gf:${game.id}`).row();
  kb.text("📝 My wishlist", `wl:${game.id}`).text("➕ Add wish", `wa:${game.id}`).row();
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
  await api.sendMessage(userId, lines.join("\n"), { parse_mode: "HTML", reply_markup: kb });
}

async function showMyList(ctx: Context, repo: Repo, game: Game, edit: boolean) {
  const userId = ctx.from!.id;
  const items = repo.getWishlist(game.id, userId);
  const kb = new InlineKeyboard();
  for (const i of items) kb.text(`❌ ${short(i.text, 40)}`, `wr:${game.id}:${i.id}`).row();
  kb.text("➕ Add wish", `wa:${game.id}`).text("« Menu", `mn:${game.id}`);
  const text = [
    `📝 <b>Your wishlist</b> — ${esc(game.chatTitle)}`,
    "<i>Only your Secret Santa can see it. Tap ❌ to remove an item.</i>",
    "",
    formatList(items, "<i>empty</i>"),
  ].join("\n");
  if (edit) {
    try {
      return void (await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb }));
    } catch {
      /* fall through to a new message */
    }
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

async function addItem(ctx: Context, repo: Repo, game: Game, text: string) {
  if (!text.trim()) return void (await ctx.reply("That item is empty."));
  if (text.length > MAX_ITEM_LEN) {
    await ctx.reply(`Note: items are limited to ${MAX_ITEM_LEN} characters, I trimmed it.`);
  }
  try {
    repo.addWish(game.id, ctx.from!.id, text);
  } catch (e) {
    return void (await ctx.reply((e as Error).message));
  }
  await showMyList(ctx, repo, game, false);
  await notifyGiver(ctx.api, repo, game, ctx.from!.id);
}

/** Pings the Secret Santa of `receiverId` — without telling the receiver anything. */
async function notifyGiver(api: Api, repo: Repo, game: Game, receiverId: number) {
  if (game.status !== "drawn") return;
  const giver = repo.giverOf(game, receiverId);
  if (giver === undefined) return;
  try {
    await api.sendMessage(
      giver,
      `🔔 Your giftee in <b>${esc(game.chatTitle)}</b> updated their wishlist.`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🎁 Show it", `gf:${game.id}`) },
    );
  } catch {
    /* giver hasn't started the bot */
  }
}
