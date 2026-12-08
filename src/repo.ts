import { randomId, secureShuffle } from "./crypto.js";
import type { EncryptedStore } from "./store.js";

export interface Member {
  id: number;
  name: string;
  username?: string;
}

/** Everything the bot knows about a group chat. */
export interface ChatRecord {
  title: string;
  /** Members the bot has seen in this group (Telegram has no "list members" API). */
  members: Member[];
  activeGameId?: string;
}

export type GameStatus = "open" | "drawn";

export interface Game {
  id: string;
  chatId: number;
  chatTitle: string;
  organizerId: number;
  status: GameStatus;
  participants: Member[];
  /** giverId -> receiverId. Only ever revealed to the giver in a private chat. */
  assignments?: Record<string, number>;
  panelMessageId?: number;
  createdAt: number;
}

export interface UserRecord {
  gameIds: string[];
  currentGameId?: string;
  /**
   * "Adding mode": while set, every text message in the private chat becomes
   * wishlist item(s) for this game, until the user taps Done or it expires.
   */
  awaitingItemFor?: string;
  /** When adding mode was last used (ms). */
  awaitingSince?: number;
}

export interface WishItem {
  id: string;
  text: string;
}

export const MIN_PARTICIPANTS = 3;
export const MAX_ITEMS = 30;
export const MAX_ITEM_LEN = 300;

/**
 * Builds a random derangement as a single cycle: shuffle, then each person
 * gives to the next one. Nobody draws themselves, and there are no closed
 * pairs (A->B, B->A) unless there are only 2 people.
 */
export function drawAssignments(ids: readonly number[]): Record<string, number> {
  if (ids.length < 2) throw new Error("Need at least 2 participants");
  const order = secureShuffle(ids);
  const result: Record<string, number> = {};
  order.forEach((giver, i) => {
    result[String(giver)] = order[(i + 1) % order.length]!;
  });
  return result;
}

export class Repo {
  constructor(private readonly s: EncryptedStore) {}

  // ---------- chats ----------
  getChat(chatId: number): ChatRecord | undefined {
    return this.s.get<ChatRecord>("chat", chatId);
  }

  /** Remember a group member (called for every message / join we observe). */
  rememberMember(chatId: number, title: string, m: Member): void {
    this.s.update<ChatRecord>("chat", [chatId], (cur) => {
      const rec = cur ?? { title, members: [] };
      rec.title = title;
      const i = rec.members.findIndex((x) => x.id === m.id);
      if (i === -1) rec.members.push(m);
      else rec.members[i] = m;
      return rec;
    });
  }

  forgetMember(chatId: number, userId: number): void {
    this.s.update<ChatRecord>("chat", [chatId], (cur) => {
      if (!cur) return cur;
      cur.members = cur.members.filter((x) => x.id !== userId);
      return cur;
    });
  }

  /** A basic group upgraded to a supergroup gets a new id. */
  migrateChat(fromId: number, toId: number): void {
    const rec = this.getChat(fromId);
    if (!rec) return;
    this.s.set("chat", [toId], rec);
    this.s.delete("chat", fromId);
    if (rec.activeGameId) {
      const g = this.getGame(rec.activeGameId);
      if (g) {
        g.chatId = toId;
        delete g.panelMessageId;
        this.saveGame(g);
      }
    }
  }

  // ---------- games ----------
  getGame(gameId: string): Game | undefined {
    return this.s.get<Game>("game", gameId);
  }

  getActiveGame(chatId: number): Game | undefined {
    const id = this.getChat(chatId)?.activeGameId;
    return id ? this.getGame(id) : undefined;
  }

  createGame(chatId: number, chatTitle: string, organizer: Member): Game {
    const game: Game = {
      id: randomId(),
      chatId,
      chatTitle,
      organizerId: organizer.id,
      status: "open",
      participants: [organizer],
      createdAt: Date.now(),
    };
    this.s.set("game", [game.id], game);
    this.s.update<ChatRecord>("chat", [chatId], (cur) => {
      const rec = cur ?? { title: chatTitle, members: [] };
      rec.activeGameId = game.id;
      return rec;
    });
    this.linkUser(organizer.id, game.id);
    return game;
  }

  saveGame(game: Game): void {
    this.s.set("game", [game.id], game);
  }

  /** Toggle participation. Returns the new state, or undefined if the game is locked. */
  toggleParticipant(gameId: string, m: Member, force?: boolean): boolean | undefined {
    let joined: boolean | undefined;
    this.s.update<Game>("game", [gameId], (g) => {
      if (!g || g.status !== "open") return g;
      const has = g.participants.some((p) => p.id === m.id);
      joined = force ?? !has;
      if (joined && !has) g.participants.push(m);
      if (!joined && has) g.participants = g.participants.filter((p) => p.id !== m.id);
      return g;
    });
    if (joined === true) this.linkUser(m.id, gameId);
    if (joined === false) this.unlinkUser(m.id, gameId);
    return joined;
  }

  draw(gameId: string): Game {
    const g = this.getGame(gameId);
    if (!g) throw new Error("Game not found");
    if (g.status !== "open") throw new Error("Already drawn");
    if (g.participants.length < MIN_PARTICIPANTS) {
      throw new Error(`Need at least ${MIN_PARTICIPANTS} participants`);
    }
    g.assignments = drawAssignments(g.participants.map((p) => p.id));
    g.status = "drawn";
    this.saveGame(g);
    return g;
  }

  deleteGame(gameId: string): void {
    const g = this.getGame(gameId);
    if (!g) return;
    for (const p of g.participants) {
      this.unlinkUser(p.id, gameId);
      this.s.delete("wish", gameId, p.id);
    }
    this.s.delete("game", gameId);
    this.s.update<ChatRecord>("chat", [g.chatId], (cur) => {
      if (cur?.activeGameId === gameId) delete cur.activeGameId;
      return cur;
    });
  }

  /** The member this user must give a gift to, if the draw happened. */
  receiverOf(game: Game, giverId: number): Member | undefined {
    const rid = game.assignments?.[String(giverId)];
    return rid === undefined ? undefined : game.participants.find((p) => p.id === rid);
  }

  /** The giver for this user. Only used internally (to notify), never shown. */
  giverOf(game: Game, receiverId: number): number | undefined {
    const e = Object.entries(game.assignments ?? {}).find(([, r]) => r === receiverId);
    return e ? Number(e[0]) : undefined;
  }

  // ---------- users ----------
  getUser(userId: number): UserRecord {
    return this.s.get<UserRecord>("user", userId) ?? { gameIds: [] };
  }

  saveUser(userId: number, u: UserRecord): void {
    this.s.set("user", [userId], u);
  }

  /** Active games this user participates in (cleans up stale links). */
  userGames(userId: number): Game[] {
    const u = this.getUser(userId);
    const games = u.gameIds
      .map((id) => this.getGame(id))
      .filter((g): g is Game => !!g && g.participants.some((p) => p.id === userId));
    if (games.length !== u.gameIds.length) {
      u.gameIds = games.map((g) => g.id);
      if (u.currentGameId && !u.gameIds.includes(u.currentGameId)) delete u.currentGameId;
      this.saveUser(userId, u);
    }
    return games;
  }

  private linkUser(userId: number, gameId: string): void {
    this.s.update<UserRecord>("user", [userId], (u) => {
      const rec = u ?? { gameIds: [] };
      if (!rec.gameIds.includes(gameId)) rec.gameIds.push(gameId);
      return rec;
    });
  }

  private unlinkUser(userId: number, gameId: string): void {
    this.s.update<UserRecord>("user", [userId], (u) => {
      if (!u) return u;
      u.gameIds = u.gameIds.filter((id) => id !== gameId);
      if (u.currentGameId === gameId) delete u.currentGameId;
      if (u.awaitingItemFor === gameId) {
        delete u.awaitingItemFor;
        delete u.awaitingSince;
      }
      return u;
    });
  }

  // ---------- wishlists ----------
  getWishlist(gameId: string, userId: number): WishItem[] {
    return this.s.get<WishItem[]>("wish", gameId, userId) ?? [];
  }

  /**
   * Adds several items at once (atomically). Items beyond MAX_ITEMS are not
   * added; `skipped` says how many.
   */
  addWishes(gameId: string, userId: number, texts: string[]): { added: WishItem[]; skipped: number; total: number } {
    const added: WishItem[] = [];
    let skipped = 0;
    const list = this.s.update<WishItem[]>("wish", [gameId, userId], (cur) => {
      const list = cur ?? [];
      for (const t of texts) {
        const clean = t.trim().slice(0, MAX_ITEM_LEN);
        if (!clean) continue;
        if (list.length >= MAX_ITEMS) {
          skipped++;
          continue;
        }
        const item = { id: randomId(4), text: clean };
        list.push(item);
        added.push(item);
      }
      return list;
    })!;
    return { added, skipped, total: list.length };
  }

  removeWish(gameId: string, userId: number, itemId: string): WishItem[] {
    return (
      this.s.update<WishItem[]>("wish", [gameId, userId], (cur) =>
        (cur ?? []).filter((i) => i.id !== itemId),
      ) ?? []
    );
  }
}
