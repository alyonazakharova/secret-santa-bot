import type { Api } from "grammy";
import { fetchBeacon, fetchChainInfo, roundAt, roundTime } from "./fairdraw.js";
import { updatePanelMessage, utcTime } from "./panel.js";
import { sendMenu } from "./private.js";
import type { Game, Repo } from "./repo.js";
import { label } from "./util.js";

/** How far ahead the drand round is picked, so the lock-in is posted well before it. */
const LEAD_SECONDS = 20;
/** The lock-in message must be dated at least this long before the round is published. */
const SAFETY_SECONDS = 3;
const RETRY_MS = 15_000;

const scheduled = new Set<string>();

/**
 * Organizer tapped Draw: lock participants, post the commitment, then finish
 * once the drand round is out.
 */
export async function startDraw(api: Api, repo: Repo, game: Game, botUsername: string): Promise<void> {
  const info = await fetchChainInfo();
  const round = roundAt(info, Date.now() / 1000 + LEAD_SECONDS) + 1;
  const publishAt = roundTime(info, round);
  const locked = repo.lockForDraw(game.id, round, publishAt);
  const f = locked.fair!;

  const lines = [
    `🔒 <b>Draw locked in</b>${f.attempt > 1 ? ` (attempt #${f.attempt})` : ""}`,
    "",
    `<b>Participants (${f.participants.length}):</b> ${locked.participants.map(label).join(", ")}`,
    "",
    `<b>Commitment:</b> <code>${f.commitment}</code>`,
    "It locks a secret value and the participant list, and reveals nothing about who gifts whom.",
    "",
    `<b>Public randomness:</b> drand quicknet round <b>${round}</b>, published at ${utcTime(publishAt)}, ` +
      "after this message, so nobody (including me and the organizer) can know it now.",
    "",
    "<i>Who gifts whom stays secret: each person only ever learns their own giftee.</i>",
  ];
  const msg = await api.sendMessage(locked.chatId, lines.join("\n"), { parse_mode: "HTML" });

  // Telegram stamps the message with its own server time. If that's not
  // clearly before the round is published, the lock-in proves nothing: void it.
  if (msg.date > publishAt - SAFETY_SECONDS) {
    repo.unlock(locked.id);
    await api.sendMessage(
      locked.chatId,
      `⚠️ Attempt #${f.attempt} is void: the lock-in message above arrived too close to round ${round}. ` +
        "Please tap Draw again.",
    );
    await updatePanelMessage(api, repo.getGame(locked.id)!, botUsername);
    return;
  }

  await updatePanelMessage(api, locked, botUsername);
  scheduleFinish(api, repo, locked.id, botUsername);
}

/** Waits for the game's drand round, then completes the draw. Safe to call twice. */
export function scheduleFinish(api: Api, repo: Repo, gameId: string, botUsername: string): void {
  if (scheduled.has(gameId)) return;
  const game = repo.getGame(gameId);
  if (!game?.fair || game.status !== "locked") return;
  scheduled.add(gameId);
  const wait = Math.max(0, game.fair.publishAt * 1000 - Date.now() + 1500);

  const attempt = async () => {
    try {
      const g = repo.getGame(gameId);
      if (!g?.fair || g.status !== "locked") return void scheduled.delete(gameId); // cancelled
      const beacon = await fetchBeacon(g.fair.round);
      const drawn = repo.completeDraw(gameId, beacon);
      scheduled.delete(gameId);
      if (drawn) await announceDrawn(api, repo, drawn, botUsername);
    } catch (e) {
      console.error("Finishing draw failed, retrying:", (e as Error).message);
      setTimeout(attempt, RETRY_MS);
    }
  };
  setTimeout(attempt, wait);
}

/** After a restart: finish draws that were locked in but not completed. */
export function resumePendingDraws(api: Api, repo: Repo, botUsername: string): void {
  for (const id of repo.pendingDraws()) scheduleFinish(api, repo, id, botUsername);
}

async function announceDrawn(api: Api, repo: Repo, game: Game, botUsername: string): Promise<void> {
  const f = game.fair!;
  await updatePanelMessage(api, game, botUsername);
  await api.sendMessage(
    game.chatId,
    `🎲 <b>The draw is done!</b> drand round ${f.round} gave <code>${f.randomness!.slice(0, 16)}…</code>\n` +
      "Check your private chat with me to see who you're gifting. 🤫",
    { parse_mode: "HTML" },
  );

  // Tell everyone privately. Fails (403) for people who never opened the bot;
  // they use the "Open my Secret Santa" button instead.
  let notified = 0;
  for (const p of game.participants) {
    try {
      await sendMenu(api, repo, p.id, game, "🎄 The draw is done!");
      notified++;
    } catch {
      /* hasn't started the bot */
    }
  }
  const missing = game.participants.length - notified;
  if (missing > 0) {
    await api.sendMessage(
      game.chatId,
      `${missing} participant(s) haven't opened a chat with me yet. ` +
        "Tap “Open my Secret Santa” on the panel to see who you're gifting.",
    );
  }
}
