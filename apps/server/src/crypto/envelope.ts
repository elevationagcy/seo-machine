/**
 * Envelope encryption for secrets stored in the database (client credentials, 2FA secrets).
 *
 * Each value gets its own random 256-bit data key (DEK). The value is encrypted with the DEK,
 * and the DEK is encrypted ("wrapped") with the master key, both with AES-256-GCM. The master
 * key lives only in /opt/seo/secrets.env (MASTER_KEY, mode 600) and in the owner's offline
 * copy. The "context" string (for example "credential:<id>") is bound into both encryptions as
 * additional authenticated data, so a sealed value can't be copied onto another row.
 * Rotating the master key rewraps the DEKs; the data itself isn't re-encrypted.
 * Node crypto (OpenSSL) AES-256-GCM: https://nodejs.org/api/crypto.html#class-cipheriv
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** The additional authenticated data a client credential is sealed with: ties the sealed value to its row. */
export const credentialContext = (id: string) => `credential:${id}`;

export interface Box { iv: string; ct: string; tag: string }
export interface Sealed { v: 1; kid: string; dek: Box; data: Box }

export class MasterKey {
  readonly id: string;
  private constructor(private readonly key: Buffer) { this.id = createHash("sha256").update(key).digest("hex").slice(0, 12); }
  /** MASTER_KEY: 32 random bytes, base64 (`openssl rand -base64 32`). */
  static fromBase64(b64: string | undefined | null): MasterKey {
    if (!b64) throw new Error("MASTER_KEY is not set (32 random bytes, base64; see RUNBOOK)");
    const k = Buffer.from(b64.trim(), "base64");
    if (k.length !== 32) throw new Error("MASTER_KEY must decode to exactly 32 bytes");
    return new MasterKey(k);
  }
  static generate(): string { return randomBytes(32).toString("base64"); }
  /** internal */
  _raw(): Buffer { return this.key; }
  equals(o: MasterKey): boolean { return timingSafeEqual(this.key, o._raw()); }
}

function enc(key: Buffer, plain: Buffer, aad: string): Box {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
function dec(key: Buffer, b: Box, aad: string): Buffer {
  const tag = Buffer.from(b.tag, "base64");
  if (tag.length !== 16) throw new Error("sealed value has a bad authentication tag");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(b.iv, "base64"), { authTagLength: 16 });
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(Buffer.from(b.ct, "base64")), d.final()]);
}

export function seal(mk: MasterKey, context: string, plaintext: string): Sealed {
  const dek = randomBytes(32);
  try {
    return { v: 1, kid: mk.id, dek: enc(mk._raw(), dek, "dek|" + context), data: enc(dek, Buffer.from(plaintext, "utf8"), "data|" + context) };
  } finally { dek.fill(0); }
}

export function open(mk: MasterKey, context: string, s: Sealed): string {
  if (!s || s.v !== 1) throw new Error("unknown sealed format");
  if (s.kid !== mk.id) throw new Error(`sealed with master key ${s.kid}, but the current master key is ${mk.id}`);
  const dek = dec(mk._raw(), s.dek, "dek|" + context);
  try { return dec(dek, s.data, "data|" + context).toString("utf8"); } finally { dek.fill(0); }
}

/** Rewrap the data key under a new master key (master key rotation). */
export function rewrap(oldKey: MasterKey, newKey: MasterKey, context: string, s: Sealed): Sealed {
  if (s.kid === newKey.id) return s;
  if (s.kid !== oldKey.id) throw new Error(`sealed with master key ${s.kid}, which is neither the old nor the new key`);
  const dek = dec(oldKey._raw(), s.dek, "dek|" + context);
  try { return { v: 1, kid: newKey.id, dek: enc(newKey._raw(), dek, "dek|" + context), data: s.data }; } finally { dek.fill(0); }
}
