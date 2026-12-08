import { InlineKeyboard, type Api } from "grammy";
import { MIN_PARTICIPANTS, type Game } from "./repo.js";
import { esc, label } from "./util.js";

export function utcTime(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(11, 19) + " UTC";
}

export function panelText(game: Game): string {
  const organizer = game.participants.find((p) => p.id === game.organizerId);
  const lines = [`<b>🎅 Secret Santa — ${esc(game.chatTitle)}</b>`];
  if (organizer) lines.push(`Organizer: ${label(organizer)}`);
  lines.push("", `<b>Participants (${game.participants.length}):</b>`);
  for (const p of game.participants) lines.push(`• ${label(p)}`);
  lines.push("");
  if (game.status === "open") {
    lines.push(
      `Tap <b>I'm in</b> to join, or the organizer can <b>pick members</b> / use /addsanta. ` +
        `Then the organizer runs the draw (min ${MIN_PARTICIPANTS} people).`,
    );
  } else if (game.status === "locked") {
    const f = game.fair!;
    lines.push(
      "🔒 <b>Participants are locked.</b>",
      `The draw uses public randomness from drand round <b>${f.round}</b> ` +
        `(published at ${utcTime(f.publishAt)}). Commitment: <code>${f.commitment.slice(0, 16)}…</code>`,
    );
  } else {
    lines.push(
      "✅ <b>The draw is done!</b>",
      "Open a private chat with me to see who you are Secret Santa for and to fill in your wishlist. " +
        "Nobody else can see it. 🤫",
    );
    if (game.fair && game.revealed) lines.push("", "🔓 The result has been revealed and can be verified.");
    else if (game.fair) lines.push("", "<i>After the gift exchange, the organizer can reveal and prove the result.</i>");
  }
  return lines.join("\n");
}

export function panelKeyboard(game: Game, botUsername: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (game.status === "open") {
    kb.text("🙋 I'm in / leave", `j:${game.id}`).row();
    kb.text("👥 Pick members", `pk:${game.id}:0`).text("🎲 Draw", `dr:${game.id}`).row();
    kb.text("✖ Cancel", `cx:${game.id}`);
  } else if (game.status === "locked") {
    kb.text("✖ Cancel", `cx:${game.id}`);
  } else {
    kb.url("🎁 Open my Secret Santa", `https://t.me/${botUsername}?start=${game.id}`);
    if (game.fair && !game.revealed) kb.row().text("🔓 Reveal & prove the draw", `rv:${game.id}`);
  }
  return kb;
}

/** Re-renders a game's panel message by id (no-op if it's gone). */
export async function updatePanelMessage(api: Api, game: Game, botUsername: string): Promise<void> {
  if (!game.panelMessageId) return;
  try {
    await api.editMessageText(game.chatId, game.panelMessageId, panelText(game), {
      parse_mode: "HTML",
      reply_markup: panelKeyboard(game, botUsername),
    });
  } catch {
    /* deleted or not modified */
  }
}
