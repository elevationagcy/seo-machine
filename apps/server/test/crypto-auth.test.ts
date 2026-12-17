import { describe, expect, it } from "vitest";
import { MasterKey, open, rewrap, seal } from "../src/crypto/envelope.js";
import { hashPassword, passwordProblem, verifyPassword } from "../src/auth/password.js";
import { base32Decode, base32Encode, hashRecoveryCode, hotp, newRecoveryCodes, newTotpSecret, totpAt, verifyTotp } from "../src/auth/totp.js";

describe("envelope encryption", () => {
  const mk = MasterKey.fromBase64(MasterKey.generate());
  it("round-trips, and the stored form holds no plaintext", () => {
    const s = seal(mk, "credential:abc", "wp-app-password 1234");
    expect(JSON.stringify(s)).not.toContain("wp-app-password");
    expect(open(mk, "credential:abc", s)).toBe("wp-app-password 1234");
  });
  it("detects tampering, a wrong key, and a value moved to another row", () => {
    const s = seal(mk, "credential:abc", "secret");
    const t = JSON.parse(JSON.stringify(s)); t.data.ct = Buffer.from("xxxxxx").toString("base64");
    expect(() => open(mk, "credential:abc", t)).toThrow();
    expect(() => open(MasterKey.fromBase64(MasterKey.generate()), "credential:abc", s)).toThrow(/master key/);
    expect(() => open(mk, "credential:other", s)).toThrow();
    const short = JSON.parse(JSON.stringify(s)); short.data.tag = Buffer.from(s.data.tag, "base64").subarray(0, 4).toString("base64");
    expect(() => open(mk, "credential:abc", short)).toThrow(/authentication tag/);
  });
  it("rotates the master key by rewrapping data keys", () => {
    const next = MasterKey.fromBase64(MasterKey.generate());
    const s = seal(mk, "c:1", "v");
    const r = rewrap(mk, next, "c:1", s);
    expect(r.kid).toBe(next.id);
    expect(r.data).toEqual(s.data); // data not re-encrypted
    expect(open(next, "c:1", r)).toBe("v");
    expect(() => open(mk, "c:1", r)).toThrow();
  });
  it("rejects a malformed master key", () => {
    expect(() => MasterKey.fromBase64("")).toThrow();
    expect(() => MasterKey.fromBase64(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
  });
});

describe("passwords", () => {
  it("hashes with scrypt and verifies", async () => {
    const h = await hashPassword("correct horse battery");
    expect(h.startsWith("scrypt$131072$8$1$")).toBe(true);
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("correct horse batterx", h)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });
  it("rejects weak passwords", () => {
    expect(passwordProblem("short")).toMatch(/12/);
    expect(passwordProblem("aaaaaaaaaaaaaa")).toMatch(/repeated/);
    expect(passwordProblem("stepan-is-great-2026", "stepan@monetizebrands.com")).toMatch(/email/);
    expect(passwordProblem("a long enough passphrase")).toBeNull();
  });
});

describe("TOTP (RFC 6238)", () => {
  // RFC 6238 Appendix B, SHA-1, secret "12345678901234567890", 8 digits
  const rfcSecret = Buffer.from("12345678901234567890");
  const vectors: Array<[number, string]> = [[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]];
  it("matches the RFC test vectors", () => {
    for (const [t, code] of vectors) expect(hotp(rfcSecret, Math.floor(t / 30), 8)).toBe(code);
  });
  it("base32 round-trips (RFC 4648 example)", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
  });
  it("accepts the current code and one step either side, and never the same step twice", () => {
    const s = newTotpSecret();
    const now = 1_800_000_000;
    const step = Math.floor(now / 30);
    expect(verifyTotp(s, totpAt(s, now), 0, now)).toBe(step);
    expect(verifyTotp(s, totpAt(s, now - 30), 0, now)).toBe(step - 1);
    expect(verifyTotp(s, totpAt(s, now + 30), 0, now)).toBe(step + 1);
    expect(verifyTotp(s, totpAt(s, now - 90), 0, now)).toBeNull();
    expect(verifyTotp(s, totpAt(s, now), step, now)).toBeNull(); // replay
    expect(verifyTotp(s, "12345", 0, now)).toBeNull();
    expect(verifyTotp(s, "abcdef", 0, now)).toBeNull();
  });
  it("recovery codes are unique and stored only as hashes", () => {
    const codes = newRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    expect(hashRecoveryCode(codes[0].toUpperCase())).toBe(hashRecoveryCode(codes[0]));
  });
});
