/**
 * Time-based one-time passwords for 2FA, as authenticator apps (Google Authenticator,
 * 1Password, Authy...) implement them: RFC 6238 over RFC 4226, HMAC-SHA1, 6 digits, 30-second
 * steps, secrets in base32 (RFC 4648).
 *   https://www.rfc-editor.org/rfc/rfc6238   https://www.rfc-editor.org/rfc/rfc4226
 * Codes from one step either side are accepted (clock drift), and a code's time step can be
 * used only once (the caller stores the last accepted step).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("invalid base32");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function newTotpSecret(): string { return base32Encode(randomBytes(20)); }

/** HOTP value for a counter (RFC 4226 section 5.3). */
export function hotp(secret: Buffer, counter: number, digits = 6, algo: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, secret).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export function totpAt(secretB32: string, unixSeconds: number, digits = 6): string {
  return hotp(base32Decode(secretB32), Math.floor(unixSeconds / 30), digits);
}

/**
 * Returns the matched time step, or null. Rejects steps at or before lastCounter (reuse).
 */
export function verifyTotp(secretB32: string, code: string, lastCounter: number, now = Date.now() / 1000): number | null {
  const c = String(code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const secret = base32Decode(secretB32);
  const step = Math.floor(now / 30);
  for (const s of [step - 1, step, step + 1]) {
    if (s <= lastCounter) continue;
    const want = Buffer.from(hotp(secret, s, 6));
    if (timingSafeEqual(want, Buffer.from(c))) return s;
  }
  return null;
}

export function otpauthUri(secretB32: string, account: string, issuer = "Monetize Brands SEO"): string {
  // Key URI format used by authenticator apps: https://github.com/google/google-authenticator/wiki/Key-Uri-Format
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/* ---- recovery codes: 10 single-use codes, stored only as SHA-256 ---- */
const RC_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l/i
export function newRecoveryCodes(n = 10): string[] {
  return Array.from({ length: n }, () => {
    const b = randomBytes(12);
    const chars = Array.from(b, (x) => RC_ALPHABET[x % RC_ALPHABET.length]).join("");
    return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
  });
}
export const hashRecoveryCode = (c: string) => createHash("sha256").update(c.trim().toLowerCase().replace(/\s/g, "")).digest("hex");
