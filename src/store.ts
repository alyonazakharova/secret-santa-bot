import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Cipher } from "./crypto.js";

/**
 * Encrypted key/value store on SQLite.
 *
 *   k  = HMAC(namespace, ...ids)          -> reveals nothing about the ids
 *   v  = AES-256-GCM(JSON, aad = k)       -> reveals nothing about the data
 *
 * All methods are synchronous, so a read-modify-write inside `update` can
 * never interleave with another update handler.
 */
export class EncryptedStore {
  private readonly db: DatabaseSync;
  private readonly getStmt;
  private readonly setStmt;
  private readonly delStmt;

  constructor(path: string, private readonly cipher: Cipher) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;
    `);
    this.getStmt = this.db.prepare("SELECT v FROM kv WHERE k = ?");
    this.setStmt = this.db.prepare(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    );
    this.delStmt = this.db.prepare("DELETE FROM kv WHERE k = ?");
  }

  get<T>(ns: string, ...ids: (string | number)[]): T | undefined {
    const k = this.cipher.key(ns, ...ids);
    const row = this.getStmt.get(k) as { v: Uint8Array } | undefined;
    return row ? this.cipher.decrypt<T>(row.v, k) : undefined;
  }

  set(ns: string, ids: (string | number)[], value: unknown): void {
    const k = this.cipher.key(ns, ...ids);
    this.setStmt.run(k, this.cipher.encrypt(value, k));
  }

  delete(ns: string, ...ids: (string | number)[]): void {
    this.delStmt.run(this.cipher.key(ns, ...ids));
  }

  /** Atomic read-modify-write. Returning `undefined` from `fn` deletes the row. */
  update<T>(ns: string, ids: (string | number)[], fn: (cur: T | undefined) => T | undefined): T | undefined {
    const next = fn(this.get<T>(ns, ...ids));
    if (next === undefined) this.delete(ns, ...ids);
    else this.set(ns, ids, next);
    return next;
  }

  close(): void {
    this.db.close();
  }
}
