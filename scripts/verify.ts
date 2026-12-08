/**
 * Checks a Secret Santa draw from the proof.json the bot posts on /reveal.
 *
 *   npm run verify -- proof.json            # also fetches the round from drand
 *   npm run verify -- proof.json --offline  # skip the drand lookup
 *
 * It uses the same code as the bot (src/fairdraw.ts), so read that file to see
 * exactly how the draw is computed.
 */
import { readFileSync } from "node:fs";
import { fetchBeacon, verifyProof, type Beacon, type Proof } from "../src/fairdraw.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("Usage: npm run verify -- proof.json [--offline]");
  process.exit(2);
}
const proof = JSON.parse(readFileSync(file, "utf8")) as Proof;
const name = (id: number) => proof.names?.[String(id)] ?? String(id);

let beacon: Beacon | undefined;
if (!args.includes("--offline")) {
  try {
    beacon = await fetchBeacon(proof.round);
  } catch (e) {
    console.error(`Couldn't fetch drand round ${proof.round}: ${(e as Error).message}`);
    console.error("Run again later, or with --offline to check everything except the drand value.");
    process.exit(2);
  }
}

const errors = verifyProof(proof, beacon);

console.log(`Participants:  ${proof.participants.length}`);
console.log(`Commitment:    ${proof.commitment}`);
console.log(`drand round:   ${proof.round}${beacon ? " (fetched from drand, matches)" : " (not fetched)"}`);
console.log("");
console.log("→ Compare the commitment with the 🔒 lock-in message posted in the group before the draw.");
console.log("");

if (errors.length) {
  console.log("❌ NOT VALID:");
  for (const e of errors) console.log(`   - ${e}`);
  process.exit(1);
}

console.log("✅ Valid: the assignments are exactly what the committed secret, the participant list");
console.log("   and drand's public randomness produce.\n");
let cur = proof.participants[0]!;
for (let i = 0; i < proof.participants.length; i++) {
  const next = proof.assignments[String(cur)]!;
  console.log(`   ${name(cur)} → ${name(next)}`);
  cur = next;
}
