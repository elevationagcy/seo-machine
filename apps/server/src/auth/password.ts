/**
 * Password hashing with scrypt (memory-hard; built into Node, no native module).
 * Parameters follow OWASP's minimum for scrypt (N=2^17, r=8, p=1):
 * https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt
 * Stored as  scrypt$N$r$p$<salt b64>$<hash b64>.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";

const N = 1 << 17, R = 8, P = 1, KEYLEN = 64;
const MAXMEM = 256 * 1024 * 1024;

function scrypt(pw: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((res, rej) => scryptCb(pw.normalize("NFKC"), salt, KEYLEN, { N: n, r, p, maxmem: MAXMEM }, (e, k) => (e ? rej(e) : res(k))));
}

export const MIN_PASSWORD_LENGTH = 12;

export function passwordProblem(pw: string, email?: string): string | null {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (pw.length > 256) return "That's too long (256 characters at most).";
  if (email && pw.toLowerCase().includes(email.split("@")[0].toLowerCase()) && email.split("@")[0].length >= 4) return "Don't use your email name in the password.";
  if (/^(.)\1+$/.test(pw)) return "Don't use one repeated character.";
  return null;
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${h.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = String(stored).split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  if (!(n >= 1 << 14 && n <= 1 << 20 && r >= 1 && r <= 32 && p >= 1 && p <= 16)) return false;
  const want = Buffer.from(parts[5], "base64");
  const got = await scrypt(String(pw), Buffer.from(parts[4], "base64"), n, r, p);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A fixed hash to compare against when the email doesn't exist, so timing doesn't reveal which emails have accounts. */
let dummy: string | null = null;
export async function dummyVerify(pw: string): Promise<void> {
  dummy ??= await hashPassword("not-a-real-password-" + randomBytes(8).toString("hex"));
  await verifyPassword(pw, dummy);
}
