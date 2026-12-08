import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cipher } from "../src/crypto.ts";
import { drawAssignments, Repo } from "../src/repo.ts";
import { EncryptedStore } from "../src/store.ts";

const key = () => randomBytes(32).toString("base64");

test("cipher round-trips and rejects tampering / wrong key / wrong row", () => {
  const c = new Cipher(key());
  const blob = c.encrypt({ hello: "world" }, "row1");
  assert.deepEqual(c.decrypt(blob, "row1"), { hello: "world" });
  assert.throws(() => c.decrypt(blob, "row2"));
  const bad = Buffer.from(blob);
  bad[bad.length - 1]! ^= 1;
  assert.throws(() => c.decrypt(bad, "row1"));
  assert.throws(() => new Cipher(key()).decrypt(blob, "row1"));
});

test("draw is a derangement covering everyone exactly once", () => {
  for (let n = 3; n < 40; n++) {
    const ids = Array.from({ length: n }, (_, i) => 1000 + i);
    const a = drawAssignments(ids);
    const receivers = Object.values(a);
    assert.equal(Object.keys(a).length, n);
    assert.equal(new Set(receivers).size, n);
    for (const [g, r] of Object.entries(a)) assert.notEqual(Number(g), r);
  }
});

test("database file contains no plaintext", () => {
  const dir = mkdtempSync(join(tmpdir(), "santa-"));
  const store = new EncryptedStore(join(dir, "t.db"), new Cipher(key()));
  const repo = new Repo(store);
  const alice = { id: 111111111, name: "AliceUniqueName", username: "alice_u" };
  const g = repo.createGame(-100987654321, "SuperSecretGroup", alice);
  repo.toggleParticipant(g.id, { id: 222222222, name: "BobUniqueName" });
  repo.toggleParticipant(g.id, { id: 333333333, name: "CarolUniqueName" });
  repo.addWishes(g.id, alice.id, ["PinkUnicornSlippers"]);
  repo.draw(g.id);
  store.close();

  const raw = readdirSync(dir)
    .map((f) => readFileSync(join(dir, f)).toString("latin1"))
    .join("");
  for (const needle of [
    "AliceUniqueName", "BobUniqueName", "alice_u", "SuperSecretGroup",
    "PinkUnicornSlippers", "111111111", "222222222", "987654321", g.id,
  ]) {
    assert.ok(!raw.includes(needle), `found plaintext "${needle}" in DB`);
  }
});

test("repo flow: join, draw, wishlist, privacy helpers", () => {
  const dir = mkdtempSync(join(tmpdir(), "santa-"));
  const repo = new Repo(new EncryptedStore(join(dir, "t.db"), new Cipher(key())));
  const m = (id: number) => ({ id, name: `U${id}` });
  const g = repo.createGame(-1, "G", m(1));
  repo.toggleParticipant(g.id, m(2));
  assert.throws(() => repo.draw(g.id), /at least 3/);
  repo.toggleParticipant(g.id, m(3));
  repo.addWishes(g.id, 2, ["socks"]);
  const drawn = repo.draw(g.id);
  assert.equal(repo.toggleParticipant(g.id, m(4)), undefined, "locked after draw");

  for (const p of drawn.participants) {
    const r = repo.receiverOf(drawn, p.id)!;
    assert.notEqual(r.id, p.id);
    assert.equal(repo.giverOf(drawn, r.id), p.id);
  }
  assert.deepEqual(repo.getWishlist(g.id, 2).map((i) => i.text), ["socks"]);
  assert.equal(repo.userGames(3).length, 1);

  repo.deleteGame(g.id);
  assert.equal(repo.getGame(g.id), undefined);
  assert.equal(repo.getWishlist(g.id, 2).length, 0);
  assert.equal(repo.userGames(3).length, 0);
});
