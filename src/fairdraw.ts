/**
 * Verifiable draw.
 *
 *   1. Lock-in: the bot picks a secret `salt` and posts
 *        commitment = SHA-256("secret-santa/commit/v1" \n salt \n sorted ids)
 *      in the group, together with a FUTURE drand round number.
 *   2. drand (https://drand.love) publishes that round's randomness. Nobody,
 *      including whoever runs the bot, can predict or influence it.
 *   3. seed = SHA-256("secret-santa/seed/v1" \n salt \n randomness \n sorted ids)
 *      The participants are shuffled with a deterministic generator from the
 *      seed, and each person gifts the next one in the shuffled circle.
 *   4. After the party the salt is revealed. Anyone can recompute everything
 *      and check it against the commitment posted before the draw.
 *
 * The salt was fixed before the randomness existed, and the randomness can't
 * be chosen, so the operator can't steer the result. Every lock-in is posted
 * in the group, so silently retrying until a result is "liked" is visible too.
 *
 * This file has no bot or storage dependencies, so the verify script uses
 * exactly the same code as the bot.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";

export const PROTOCOL = "secret-santa/v1";

/** drand "quicknet": a new public random value every 3 seconds. */
export const DRAND_CHAIN = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
export const DRAND_RELAYS = ["https://api.drand.sh", "https://api2.drand.sh", "https://drand.cloudflare.com"];

export interface ChainInfo {
  hash: string;
  period: number;
  genesis_time: number;
}

export interface Beacon {
  round: number;
  randomness: string;
  signature: string;
}

/** Everything needed to check a draw. Published by /reveal as proof.json. */
export interface Proof {
  protocol: typeof PROTOCOL;
  chain: string;
  round: number;
  /** Participant Telegram user ids, sorted ascending. */
  participants: number[];
  /** Display names, for humans reading the proof. Not used in any hash. */
  names?: Record<string, string>;
  commitment: string;
  salt: string;
  randomness: string;
  signature: string;
  /** giverId -> receiverId */
  assignments: Record<string, number>;
}

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest();

export function sortedIds(ids: readonly number[]): number[] {
  const out = [...new Set(ids)].sort((a, b) => a - b);
  if (out.length !== ids.length) throw new Error("Duplicate participant ids");
  return out;
}

export function newSalt(): string {
  return randomBytes(32).toString("hex");
}

export function commitmentOf(salt: string, ids: readonly number[]): string {
  return sha256(["secret-santa/commit/v1", salt, sortedIds(ids).join(",")].join("\n")).toString("hex");
}

export function seedOf(salt: string, randomness: string, ids: readonly number[]): Buffer {
  return sha256(["secret-santa/seed/v1", salt, randomness, sortedIds(ids).join(",")].join("\n"));
}

/**
 * Deterministic random integers from a seed: HMAC-SHA256(seed, counter)
 * blocks read as 32-bit numbers, with rejection sampling so every value in
 * [0, n) is exactly equally likely.
 */
export class SeededRandom {
  private buf = Buffer.alloc(0);
  private pos = 0;
  private counter = 0;

  constructor(private readonly seed: Buffer) {}

  private next32(): number {
    if (this.pos + 4 > this.buf.length) {
      const c = Buffer.alloc(4);
      c.writeUInt32BE(this.counter++);
      this.buf = createHmac("sha256", this.seed).update(c).digest();
      this.pos = 0;
    }
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  int(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new Error("bad range");
    const limit = Math.floor(2 ** 32 / n) * n;
    for (;;) {
      const x = this.next32();
      if (x < limit) return x % n;
    }
  }
}

/** Fisher–Yates on the sorted ids, driven by the seed; then a single circle. */
export function fairAssignments(salt: string, randomness: string, ids: readonly number[]): Record<string, number> {
  const order = sortedIds(ids);
  if (order.length < 2) throw new Error("Need at least 2 participants");
  const rng = new SeededRandom(seedOf(salt, randomness, order));
  for (let i = order.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const out: Record<string, number> = {};
  order.forEach((giver, i) => {
    out[String(giver)] = order[(i + 1) % order.length]!;
  });
  return out;
}

// ---------------------------------------------------------------------------
// drand

/** Round whose randomness is published at unix time `t` (seconds). */
export function roundAt(info: ChainInfo, t: number): number {
  return Math.floor((t - info.genesis_time) / info.period) + 1;
}

/** Unix time (seconds) at which `round` is published. */
export function roundTime(info: ChainInfo, round: number): number {
  return info.genesis_time + (round - 1) * info.period;
}

/** For quicknet (unchained BLS) the randomness is SHA-256 of the signature. */
export function beaconConsistent(b: Beacon): boolean {
  return sha256(Buffer.from(b.signature, "hex")).toString("hex") === b.randomness;
}

async function getJson<T>(path: string): Promise<T> {
  let last: unknown;
  for (const relay of DRAND_RELAYS) {
    try {
      const res = await fetch(`${relay}/${DRAND_CHAIN}${path}`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) return (await res.json()) as T;
      last = new Error(`${relay}: HTTP ${res.status}`);
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error("drand unreachable");
}

export async function fetchChainInfo(): Promise<ChainInfo> {
  const info = await getJson<ChainInfo>("/info");
  if (info.hash !== DRAND_CHAIN) throw new Error("drand relay returned an unexpected chain");
  return info;
}

/** Fetches a published round; throws if it isn't out yet or looks wrong. */
export async function fetchBeacon(round: number): Promise<Beacon> {
  const b = await getJson<Beacon>(`/public/${round}`);
  if (b.round !== round || !beaconConsistent(b)) throw new Error("drand returned an invalid beacon");
  return b;
}

// ---------------------------------------------------------------------------
// verification

/**
 * Checks a proof. If `beacon` is given (fetched independently from drand),
 * also checks the proof uses the real public randomness for that round.
 */
export function verifyProof(p: Proof, beacon?: Beacon): string[] {
  const errors: string[] = [];
  if (p.protocol !== PROTOCOL) errors.push(`unknown protocol ${p.protocol}`);
  if (p.chain !== DRAND_CHAIN) errors.push("proof uses a different drand chain");
  let ids: number[] = [];
  try {
    ids = sortedIds(p.participants);
  } catch (e) {
    errors.push((e as Error).message);
  }
  if (commitmentOf(p.salt, ids) !== p.commitment) {
    errors.push("salt + participants don't match the commitment posted before the draw");
  }
  if (!beaconConsistent(p)) errors.push("randomness doesn't match the drand signature");
  if (beacon) {
    if (beacon.round !== p.round || beacon.randomness !== p.randomness) {
      errors.push(`randomness differs from what drand published for round ${p.round}`);
    }
  }
  try {
    const expected = fairAssignments(p.salt, p.randomness, ids);
    const got = p.assignments ?? {};
    const same =
      Object.keys(expected).length === Object.keys(got).length &&
      Object.entries(expected).every(([g, r]) => got[g] === r);
    if (!same) errors.push("assignments are not what the inputs produce");
  } catch (e) {
    errors.push((e as Error).message);
  }
  return errors;
}
