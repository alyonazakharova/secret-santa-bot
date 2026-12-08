import type { User } from "grammy/types";
import type { Member } from "./repo.js";

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function toMember(u: User): Member {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "Unknown";
  return u.username ? { id: u.id, name, username: u.username } : { id: u.id, name };
}

/** "Name (@username)" — HTML-escaped. */
export function label(m: Member): string {
  return esc(m.name) + (m.username ? ` (@${esc(m.username)})` : "");
}

/** Clickable mention, HTML. */
export function mention(m: Member): string {
  return `<a href="tg://user?id=${m.id}">${esc(m.name)}</a>`;
}

/** Truncate button labels (Telegram renders long ones badly). */
export function short(s: string, n = 28): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/**
 * Splits a message into wishlist items: one per line, with list markers
 * ("- ", "• ", "1. ", "2) ") stripped and blank lines dropped.
 */
export function parseItems(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^(?:[-*•·–]|\d{1,3}[.)])\s+/, "").trim())
    .filter(Boolean);
}
