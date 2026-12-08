import { Composer, InlineKeyboard, type Context } from "grammy";
import { MIN_PARTICIPANTS, type Game, type Member, type Repo } from "./repo.js";
import { esc, label, short, toMember } from "./util.js";
import { resolveTargets, type Targets } from "./targets.js";
import { panelKeyboard, panelText } from "./panel.js";
import { startDraw, revealDraw } from "./drawflow.js";

const PAGE_SIZE = 12;

/** Handlers for group / supergroup chats. */
export function groupHandlers(repo: Repo): Composer<Context> {
  const c = new Composer<Context>();
  const g = c.chatType(["group", "supergroup"]);

  // ---- Learn who is in the group -------------------------------------
  // Telegram bots cannot list group members, so we remember everyone we see:
  // message authors, people joining, chat_member updates (bot must be admin),
  // and admins (fetched when a game is created).
  g.use(async (ctx, next) => {
    const from = ctx.from;
    if (from && !from.is_bot && from.id !== 777000 /* Telegram service */) {
      repo.rememberMember(ctx.chat.id, ctx.chat.title, toMember(from));
    }
    await next();
  });

  g.on("message:new_chat_members", (ctx) => {
    for (const u of ctx.message.new_chat_members) {
      if (!u.is_bot) repo.rememberMember(ctx.chat.id, ctx.chat.title, toMember(u));
    }
  });

  g.on("message:left_chat_member", (ctx) => {
    repo.forgetMember(ctx.chat.id, ctx.message.left_chat_member.id);
  });

  g.on("chat_member", (ctx) => {
    const m = ctx.chatMember.new_chat_member;
    if (m.user.is_bot) return;
    if (m.status === "left" || m.status === "kicked") repo.forgetMember(ctx.chat.id, m.user.id);
    else repo.rememberMember(ctx.chat.id, ctx.chat.title, toMember(m.user));
  });

  // Intro when the bot is added; thanks when it's made admin.
  g.on("my_chat_member", async (ctx) => {
    const before = ctx.myChatMember.old_chat_member.status;
    const now = ctx.myChatMember.new_chat_member.status;
    const wasOut = before === "left" || before === "kicked";
    const isIn = now === "member" || now === "administrator";
    if (wasOut && isIn) {
      await ctx.reply(INTRO(now === "administrator"), { parse_mode: "HTML" });
    } else if (before === "member" && now === "administrator") {
      await ctx.reply("👍 Thanks for making me an admin! Now I can see who's in the chat for <b>Pick members</b>.", {
        parse_mode: "HTML",
      });
    }
  });

  // Group -> supergroup upgrade changes the chat id; move our data along.
  g.on("message:migrate_to_chat_id", (ctx) => {
    repo.migrateChat(ctx.chat.id, ctx.message.migrate_to_chat_id);
  });

  // ---- Commands --------------------------------------------------------
  g.command(["santa", "newsanta", "start"], async (ctx) => {
    if (!ctx.from) return;
    if (isAnonymous(ctx)) return void (await ctx.reply(ANON_MSG));
    let game = repo.getActiveGame(ctx.chat.id);
    if (!game) {
      game = repo.createGame(ctx.chat.id, ctx.chat.title, toMember(ctx.from));
      await seedAdmins(ctx, repo);
    }
    const msg = await ctx.reply(panelText(game), {
      parse_mode: "HTML",
      reply_markup: panelKeyboard(game, ctx.me.username ?? ""),
    });
    game.panelMessageId = msg.message_id;
    repo.saveGame(game);
  });

  g.command("cancelsanta", async (ctx) => {
    const game = repo.getActiveGame(ctx.chat.id);
    if (!game) return void (await ctx.reply("There is no active Secret Santa here."));
    if (!(await isManager(ctx, game))) {
      return void (await ctx.reply("Only the organizer or a group admin can cancel."));
    }
    repo.deleteGame(game.id);
    await ctx.reply("🗑 Secret Santa cancelled. All its data (including wishlists) was deleted.");
  });

  // /addsanta, /removesanta — reply to someone's message, and/or mention people.
  // Telegram sends a command picked from the menu immediately, so a bare
  // /addsanta opens a reply box and waits for the people to be tagged.
  for (const [cmd, add] of [["addsanta", true], ["removesanta", false]] as const) {
    g.command(cmd, async (ctx) => {
      const game = await manageableGame(ctx, repo);
      if (!game) return;
      const t = resolveTargets(ctx.message, knownMembers(repo, game), ctx.me);
      if (t.found.length || t.problems.length) return applyTargets(ctx, repo, game, add, t);

      const prompt = await ctx.reply(
        add
          ? "👥 Who should I add? Tag them in your reply (type @ to pick people), as many as you like."
          : "👥 Who should I remove? Tag them in your reply.",
        {
          reply_parameters: { message_id: ctx.message.message_id },
          reply_markup: { force_reply: true, selective: true, input_field_placeholder: "@name @name" },
        },
      );
      pending.set(pendingKey(ctx.chat.id, ctx.from.id), {
        add,
        promptId: prompt.message_id,
        until: Date.now() + PENDING_TTL_MS,
      });
    });
  }

  // The follow-up to a bare /addsanta: a reply to the prompt, or any message
  // from the same person that tags someone.
  g.on("message", async (ctx, next) => {
    const key = pendingKey(ctx.chat.id, ctx.from.id);
    const p = pending.get(key);
    if (!p || p.until < Date.now()) {
      pending.delete(key);
      return next();
    }
    const msg = ctx.message;
    const repliesToPrompt = msg.reply_to_message?.message_id === p.promptId;
    const tags = (msg.entities ?? []).some((e) => e.type === "mention" || e.type === "text_mention");
    if (!repliesToPrompt && !tags) return next();
    pending.delete(key);

    const game = await manageableGame(ctx, repo);
    if (!game) return;
    const t = resolveTargets(msg, knownMembers(repo, game), ctx.me, p.promptId);
    if (!t.found.length && !t.problems.length) {
      return void (await ctx.reply(`I didn't find anyone tagged there. Try /${p.add ? "addsanta" : "removesanta"} again.`));
    }
    await applyTargets(ctx, repo, game, p.add, t);
  });

  g.command("help", (ctx) => ctx.reply(GROUP_HELP, { parse_mode: "HTML" }));

  // ---- Panel buttons ---------------------------------------------------
  // j:<gid>  join / leave
  g.callbackQuery(/^j:(.+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game) return ctx.answerCallbackQuery({ text: "This game is no longer active." });
    if (game.status !== "open") return ctx.answerCallbackQuery({ text: "The draw already happened." });
    const joined = repo.toggleParticipant(game.id, toMember(ctx.from));
    await ctx.answerCallbackQuery({ text: joined ? "You're in! 🎁" : "You left the game." });
    await refreshPanel(ctx, repo, game.id);
  });

  // pk:<gid>:<page>  open member picker
  g.callbackQuery(/^pk:([^:]+):(\d+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game || game.status !== "open") return ctx.answerCallbackQuery({ text: "Not available." });
    if (!(await isManager(ctx, game))) {
      return ctx.answerCallbackQuery({ text: "Only the organizer or an admin can pick members.", show_alert: true });
    }
    await ctx.answerCallbackQuery();
    await showPicker(ctx, repo, game, Number(ctx.match[2]));
  });

  // t:<gid>:<uid>:<page>  toggle a member in the picker
  g.callbackQuery(/^t:([^:]+):(\d+):(\d+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game || game.status !== "open") return ctx.answerCallbackQuery({ text: "Not available." });
    if (!(await isManager(ctx, game))) {
      return ctx.answerCallbackQuery({ text: "Only the organizer or an admin can pick members.", show_alert: true });
    }
    const uid = Number(ctx.match[2]);
    const member = knownMembers(repo, game).find((m) => m.id === uid);
    if (!member) return ctx.answerCallbackQuery({ text: "Unknown member." });
    const joined = repo.toggleParticipant(game.id, member);
    await ctx.answerCallbackQuery({ text: `${member.name}: ${joined ? "added" : "removed"}` });
    await showPicker(ctx, repo, repo.getGame(game.id)!, Number(ctx.match[3]));
  });

  // pv:<gid>  back to the panel
  g.callbackQuery(/^pv:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await refreshPanel(ctx, repo, ctx.match[1]!);
  });

  // dr:<gid>  draw: lock in, then finish when the drand round is out
  g.callbackQuery(/^dr:(.+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game || game.status !== "open") return ctx.answerCallbackQuery({ text: "Not available." });
    if (!(await isManager(ctx, game))) {
      return ctx.answerCallbackQuery({ text: "Only the organizer or an admin can run the draw.", show_alert: true });
    }
    if (game.participants.length < MIN_PARTICIPANTS) {
      return ctx.answerCallbackQuery({
        text: `Need at least ${MIN_PARTICIPANTS} participants.`,
        show_alert: true,
      });
    }
    await ctx.answerCallbackQuery({ text: "🔒 Locking in…" });
    if (!game.panelMessageId && ctx.callbackQuery.message) {
      game.panelMessageId = ctx.callbackQuery.message.message_id;
      repo.saveGame(game);
    }
    try {
      await startDraw(ctx.api, repo, repo.getGame(game.id)!, ctx.me.username ?? "");
    } catch (e) {
      repo.unlock(game.id);
      console.error("Draw failed:", (e as Error).message);
      await ctx.reply("⚠️ I couldn't reach the public randomness service (drand). Nothing was drawn; try again in a minute.");
    }
  });

  // rv:<gid> / /reveal  ask before revealing everything
  const askReveal = async (ctx: Context, game: Game) => {
    await ctx.reply(
      "🔓 <b>Reveal the draw?</b>\n\nThis posts here <b>who gifted whom</b> and the proof file. " +
        "Do it only after the gift exchange.",
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("Yes, reveal", `rvy:${game.id}`).text("Not yet", "rvn"),
      },
    );
  };
  g.callbackQuery(/^rv:(.+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game || game.status !== "drawn") return ctx.answerCallbackQuery({ text: "Not available." });
    if (!(await isManager(ctx, game))) {
      return ctx.answerCallbackQuery({ text: "Only the organizer or an admin can reveal.", show_alert: true });
    }
    await ctx.answerCallbackQuery();
    await askReveal(ctx, game);
  });
  g.command("reveal", async (ctx) => {
    const game = repo.getActiveGame(ctx.chat.id);
    if (!game || game.status !== "drawn") return void (await ctx.reply("There's no finished draw to reveal here."));
    if (!(await isManager(ctx, game))) return void (await ctx.reply("Only the organizer or a group admin can reveal."));
    if (!game.fair) return void (await ctx.reply("This draw was made before verifiable draws existed, so it can't be proven."));
    await askReveal(ctx, game);
  });
  g.callbackQuery(/^rvy:(.+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game || game.status !== "drawn") return ctx.answerCallbackQuery({ text: "Not available." });
    if (!(await isManager(ctx, game))) {
      return ctx.answerCallbackQuery({ text: "Only the organizer or an admin can reveal.", show_alert: true });
    }
    await ctx.answerCallbackQuery();
    try {
      await ctx.deleteMessage();
    } catch {
      /* ignore */
    }
    try {
      await revealDraw(ctx.api, repo, game, ctx.me.username ?? "");
    } catch (e) {
      await ctx.reply(`⚠️ ${(e as Error).message}`);
    }
  });
  g.callbackQuery("rvn", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "OK, not yet." });
    try {
      await ctx.deleteMessage();
    } catch {
      /* ignore */
    }
  });

  // cx:<gid>  cancel from the panel
  g.callbackQuery(/^cx:(.+)$/, async (ctx) => {
    const game = activeFromCb(repo, ctx, ctx.match[1]!);
    if (!game) return ctx.answerCallbackQuery({ text: "Not available." });
    if (!(await isManager(ctx, game))) {
      return ctx.answerCallbackQuery({ text: "Only the organizer or an admin can cancel.", show_alert: true });
    }
    repo.deleteGame(game.id);
    await ctx.answerCallbackQuery({ text: "Cancelled." });
    await ctx.editMessageText("🗑 Secret Santa cancelled. All its data was deleted.");
  });

  return c;
}

// ---------------------------------------------------------------------------

/** Bare /addsanta waiting for the person to tag people. Memory only. */
interface PendingTargets {
  add: boolean;
  promptId: number;
  until: number;
}
const PENDING_TTL_MS = 5 * 60_000;
const pending = new Map<string, PendingTargets>();
const pendingKey = (chatId: number, userId: number) => `${chatId}:${userId}`;

/** Active, still-open game that the sender may manage; replies with the reason otherwise. */
async function manageableGame(ctx: Context, repo: Repo): Promise<Game | undefined> {
  if (isAnonymous(ctx)) return void (await ctx.reply(ANON_MSG));
  const game = repo.getActiveGame(ctx.chat!.id);
  if (!game) return void (await ctx.reply("There is no active Secret Santa here. Start one with /santa."));
  if (!(await isManager(ctx, game))) {
    return void (await ctx.reply("Only the organizer or a group admin can do that."));
  }
  if (game.status !== "open") {
    return void (await ctx.reply("The draw already happened — participants are locked."));
  }
  return game;
}

async function applyTargets(ctx: Context, repo: Repo, game: Game, add: boolean, t: Targets): Promise<void> {
  const chat = ctx.chat as { id: number; title: string };
  const changed: Member[] = [];
  const unchanged: Member[] = [];
  for (const m of t.found) {
    repo.rememberMember(chat.id, chat.title, m);
    const inGame = game.participants.some((p) => p.id === m.id);
    if (inGame === add) unchanged.push(m);
    else if (repo.toggleParticipant(game.id, m, add) === add) changed.push(m);
  }

  const lines: string[] = [];
  if (changed.length) lines.push(`${add ? "✅ Added" : "➖ Removed"}: ${changed.map(label).join(", ")}`);
  if (unchanged.length) {
    lines.push(`${add ? "Already in" : "Wasn't in the game"}: ${unchanged.map(label).join(", ")}`);
  }
  if (t.problems.length) {
    lines.push("⚠️ Couldn't use:", ...t.problems.map((p) => `• ${esc(p)}`));
    if (add) lines.push("<i>Tip: reply to their message with /addsanta, or ask them to tap “I'm in”.</i>");
  }
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  if (changed.length) await updatePanel(ctx, repo, game.id);
}

const INTRO = (isAdmin: boolean) =>
  [
    "🎅 <b>Ho-ho-ho! I'm your Secret Santa helper.</b>",
    "",
    "1. Send /santa to start a game. Whoever sends it is the organizer.",
    "2. People join with <b>I'm in</b>, or the organizer adds them (<b>Pick members</b> or /addsanta).",
    "3. The organizer runs the draw.",
    "",
    "Then everyone opens a private chat with me to see who they're gifting and fill in a wishlist. " +
      "Nobody else sees your giftee or your wishlist. 🤫",
    ...(isAdmin
      ? []
      : [
          "",
          "<i>Tip: make me an admin (no special rights needed) so I can see everyone in the chat " +
            "for Pick members. Telegram doesn't let bots list members otherwise.</i>",
        ]),
  ].join("\n");

const GROUP_HELP = [
  "<b>🎅 Secret Santa</b>",
  "",
  "/santa — start a Secret Santa here (or show the current one)",
  "/cancelsanta — cancel it and delete all its data",
  "/addsanta — add people: reply to their message, or /addsanta @user1 @user2",
  "/removesanta — remove people (same way)",
  "/reveal — after the gift exchange: show who gifted whom and prove the draw was fair",
  "",
  "Members join with <b>I'm in</b>, or the organizer picks them with <b>Pick members</b> or /addsanta.",
  "The organizer is whoever started the game; group admins can manage it too.",
  "After the draw, everyone opens a private chat with me to see who they gift and fill in a wishlist.",
  "Nobody in the group can see assignments or wishlists.",
].join("\n");

const ANON_MSG =
  "You're posting as an anonymous admin, so I can't tell who you are. " +
  "Turn off “Remain anonymous” in your admin settings and try again.";

/** Anonymous admins (GroupAnonymousBot) and posts sent as a channel/group. */
function isAnonymous(ctx: Context): boolean {
  return !!ctx.message?.sender_chat || ctx.from?.id === 1087968824;
}

/** Re-renders the game's panel message (when the change didn't come from its buttons). */
async function updatePanel(ctx: Context, repo: Repo, gid: string): Promise<void> {
  const game = repo.getGame(gid);
  if (!game?.panelMessageId) return;
  try {
    await ctx.api.editMessageText(game.chatId, game.panelMessageId, panelText(game), {
      parse_mode: "HTML",
      reply_markup: panelKeyboard(game, ctx.me.username ?? ""),
    });
  } catch {
    /* panel deleted or not modified */
  }
}

function activeFromCb(repo: Repo, ctx: Context, gid: string): Game | undefined {
  const game = repo.getGame(gid);
  // The callback must come from the same chat the game belongs to.
  return game && game.chatId === ctx.chat?.id ? game : undefined;
}

async function isManager(ctx: Context, game: Game): Promise<boolean> {
  if (!ctx.from) return false;
  if (ctx.from.id === game.organizerId) return true;
  try {
    const m = await ctx.api.getChatMember(game.chatId, ctx.from.id);
    return m.status === "creator" || m.status === "administrator";
  } catch {
    return false;
  }
}

async function seedAdmins(ctx: Context, repo: Repo): Promise<void> {
  const chat = ctx.chat;
  if (!chat || chat.type === "private" || chat.type === "channel") return;
  try {
    for (const a of await ctx.api.getChatAdministrators(chat.id)) {
      if (!a.user.is_bot) repo.rememberMember(chat.id, chat.title, toMember(a.user));
    }
  } catch {
    /* not critical */
  }
}

/** Members the bot knows about in this chat, plus current participants. */
function knownMembers(repo: Repo, game: Game): Member[] {
  const byId = new Map<number, Member>();
  for (const m of repo.getChat(game.chatId)?.members ?? []) byId.set(m.id, m);
  for (const p of game.participants) if (!byId.has(p.id)) byId.set(p.id, p);
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function refreshPanel(ctx: Context, repo: Repo, gid: string): Promise<void> {
  const game = repo.getGame(gid);
  if (!game) return;
  try {
    await ctx.editMessageText(panelText(game), {
      parse_mode: "HTML",
      reply_markup: panelKeyboard(game, ctx.me.username ?? ""),
    });
  } catch {
    /* "message is not modified" etc. */
  }
}

async function showPicker(ctx: Context, repo: Repo, game: Game, page: number): Promise<void> {
  const all = knownMembers(repo, game);
  const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const selected = new Set(game.participants.map((x) => x.id));

  const kb = new InlineKeyboard();
  all.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE).forEach((m, i) => {
    kb.text(`${selected.has(m.id) ? "✅" : "⬜"} ${short(m.name)}`, `t:${game.id}:${m.id}:${p}`);
    if (i % 2 === 1) kb.row();
  });
  kb.row();
  if (pages > 1) {
    if (p > 0) kb.text("« Prev", `pk:${game.id}:${p - 1}`);
    kb.text(`${p + 1}/${pages}`, `pk:${game.id}:${p}`);
    if (p < pages - 1) kb.text("Next »", `pk:${game.id}:${p + 1}`);
    kb.row();
  }
  kb.text("✔ Done", `pv:${game.id}`);

  const text = [
    `<b>👥 Pick participants</b> (${selected.size} selected)`,
    "",
    "Tap a name to add/remove it.",
    "<i>Only members I've seen are listed (people who wrote in the chat, joined, or are admins). " +
      "Anyone missing can tap “I'm in” themselves.</i>",
  ].join("\n");

  try {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  } catch {
    /* not modified */
  }
}
