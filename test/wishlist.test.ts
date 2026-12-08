import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cipher } from "../src/crypto.ts";
import { MAX_ITEMS, Repo } from "../src/repo.ts";
import { EncryptedStore } from "../src/store.ts";
import { parseItems } from "../src/util.ts";

test("parseItems splits lines and strips list markers", () => {
  assert.deepEqual(
    parseItems("- socks\n\n• mug  \n1. book https://ex.com/2.5\n2) lego\n  plain"),
    ["socks", "mug", "book https://ex.com/2.5", "lego", "plain"],
  );
  assert.deepEqual(parseItems("   \n  "), []);
  assert.deepEqual(parseItems("2024 calendar"), ["2024 calendar"]);
});

test("addWishes adds a batch and stops at the limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "santa-"));
  const repo = new Repo(new EncryptedStore(join(dir, "t.db"), new Cipher(randomBytes(32).toString("base64"))));
  const g = repo.createGame(-1, "G", { id: 1, name: "A" });
  const first = repo.addWishes(g.id, 1, ["a", "b", " ", "c"]);
  assert.equal(first.added.length, 3);
  assert.equal(first.total, 3);
  const many = Array.from({ length: MAX_ITEMS }, (_, i) => `x${i}`);
  const r = repo.addWishes(g.id, 1, many);
  assert.equal(r.total, MAX_ITEMS);
  assert.equal(r.added.length, MAX_ITEMS - 3);
  assert.equal(r.skipped, 3);
  // Wishlists are per game: same person, another group, separate list.
  const g2 = repo.createGame(-2, "G2", { id: 1, name: "A" });
  assert.equal(repo.getWishlist(g2.id, 1).length, 0);
  assert.equal(repo.userGames(1).length, 2);
});
