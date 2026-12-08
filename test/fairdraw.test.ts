import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cipher } from "../src/crypto.ts";
import {
  commitmentOf, fairAssignments, newSalt, roundAt, roundTime, SeededRandom,
} from "../src/fairdraw.ts";
import { Repo } from "../src/repo.ts";
import { EncryptedStore } from "../src/store.ts";
import { fakeBeacon } from "./helpers.ts";

const hex = () => randomBytes(32).toString("hex");

test("fair draw: everyone gives once, receives once, never to themselves", () => {
  for (let n = 3; n < 40; n++) {
    const ids = Array.from({ length: n }, (_, i) => 1000 + i * 7);
    const a = fairAssignments(newSalt(), hex(), ids);
    assert.equal(Object.keys(a).length, n);
    assert.equal(new Set(Object.values(a)).size, n);
    for (const [g, r] of Object.entries(a)) assert.notEqual(Number(g), r);
  }
});

test("fair draw is deterministic and doesn't depend on input order", () => {
  const salt = newSalt();
  const rnd = hex();
  const ids = [5, 3, 9, 1, 12, 8, 4, 11, 7, 2];
  const a = fairAssignments(salt, rnd, ids);
  assert.deepEqual(fairAssignments(salt, rnd, [...ids].sort((x, y) => x - y)), a);
  // 9! = 362880 possible circles, so a collision here is practically impossible.
  assert.notDeepEqual(fairAssignments(salt, hex(), ids), a);
});

test("fair draw is a fixed, known output for fixed inputs (protocol stability)", () => {
  const a = fairAssignments("00".repeat(32), "11".repeat(32), [1, 2, 3, 4, 5]);
  // Guards against accidental changes to how the draw is computed.
  assert.deepEqual(a, FIXED);
});
const FIXED = { "1": 2, "2": 5, "3": 4, "4": 1, "5": 3 };

test("seeded generator is roughly uniform", () => {
  const rng = new SeededRandom(randomBytes(32));
  const counts = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 60000; i++) counts[rng.int(6)]!++;
  for (const c of counts) assert.ok(c > 9400 && c < 10600, `skewed: ${counts}`);
});

test("drand round timing", () => {
  const info = { hash: "x", period: 3, genesis_time: 1000 };
  assert.equal(roundAt(info, 1000), 1);
  assert.equal(roundAt(info, 1002.9), 1);
  assert.equal(roundAt(info, 1003), 2);
  assert.equal(roundTime(info, 2), 1003);
  assert.equal(roundAt(info, roundTime(info, 1234)), 1234);
});

test("repo draw uses the committed salt, the list and the beacon", () => {
  const dir = mkdtempSync(join(tmpdir(), "santa-"));
  const repo = new Repo(new EncryptedStore(join(dir, "t.db"), new Cipher(randomBytes(32).toString("base64"))));
  const g = repo.createGame(-1, "G", { id: 30, name: "C" });
  repo.toggleParticipant(g.id, { id: 10, name: "A" });
  repo.toggleParticipant(g.id, { id: 20, name: "B" });
  repo.toggleParticipant(g.id, { id: 40, name: "D" });
  const f = repo.lockForDraw(g.id, 77, 0).fair!;
  assert.deepEqual(f.participants, [10, 20, 30, 40]);
  assert.equal(f.commitment, commitmentOf(f.salt, [40, 30, 20, 10]));
  const beacon = fakeBeacon(77);
  const drawn = repo.completeDraw(g.id, beacon)!;
  assert.deepEqual(drawn.assignments, fairAssignments(f.salt, beacon.randomness, f.participants));
  assert.equal(drawn.fair!.randomness, beacon.randomness);
});
