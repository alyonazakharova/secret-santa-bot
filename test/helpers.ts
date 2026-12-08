import { createHash, randomBytes } from "node:crypto";
import type { Beacon } from "../src/fairdraw.ts";

/** A beacon that passes the randomness == sha256(signature) check. */
export function fakeBeacon(round: number): Beacon {
  const signature = randomBytes(48).toString("hex");
  return { round, signature, randomness: createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex") };
}
