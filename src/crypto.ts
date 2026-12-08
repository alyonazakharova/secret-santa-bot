import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
} from "node:crypto";

const IV_LEN = 12;
const TAG_LEN = 16;
const VERSION = 1;

/**
 * Encrypts every value with AES-256-GCM and turns every lookup key into an
 * HMAC-SHA256 digest, so the database file contains no readable data at all:
 * no Telegram IDs, names, wishlists or assignments.
 *
 * Two independent subkeys are derived from SECRET_KEY with HKDF.
 */
export class Cipher {
  private readonly encKey: Buffer;
  private readonly macKey: Buffer;

  constructor(masterKeyBase64: string) {
    const master = Buffer.from(masterKeyBase64, "base64");
    if (master.length !== 32) {
      throw new Error("SECRET_KEY must be 32 bytes, base64-encoded (npm run gen-key)");
    }
    this.encKey = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "santa/enc/v1", 32));
    this.macKey = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "santa/mac/v1", 32));
  }

  /** Deterministic, irreversible key used as the DB primary key. */
  key(...parts: (string | number)[]): string {
    return createHmac("sha256", this.macKey).update(parts.join("\u0000")).digest("base64url");
  }

  /**
   * `aad` binds the ciphertext to its row key, so an attacker with write
   * access to the DB cannot swap one row's value into another row.
   */
  encrypt(value: unknown, aad: string): Buffer {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, iv);
    cipher.setAAD(Buffer.from(aad));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
  }

  decrypt<T>(blob: Uint8Array, aad: string): T {
    const buf = Buffer.from(blob);
    if (buf[0] !== VERSION) throw new Error("Unknown ciphertext version");
    const iv = buf.subarray(1, 1 + IV_LEN);
    const tag = buf.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
    const body = buf.subarray(1 + IV_LEN + TAG_LEN);
    const decipher = createDecipheriv("aes-256-gcm", this.encKey, iv);
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as T;
  }
}

/** Short random URL-safe id (used for game ids and wishlist item ids). */
export function randomId(bytes = 6): string {
  return randomBytes(bytes).toString("base64url");
}

/** Cryptographically secure Fisher–Yates shuffle (returns a new array). */
export function secureShuffle<T>(items: readonly T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
