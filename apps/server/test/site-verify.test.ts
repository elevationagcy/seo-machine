/** The one-off domain-ownership flow, against a scripted stand-in for Google (no network, no database). */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cleanDomain, confirmDomain, getDnsToken, verifyClient, VERIFY_SCOPES } from "../src/data/site-verify.js";
import { GoogleClient, SCOPES } from "../src/data/google.js";

const key = { type: "service_account", client_email: "seo@p.iam.gserviceaccount.com", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() };

function fake(dnsReady: () => boolean) {
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const f = (async (url: any, init: any) => {
    const u = String(url); const body = init?.body ? (String(init.body).startsWith("{") ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body))) : null;
    calls.push({ method: init?.method ?? "GET", url: u, body });
    const json = (code: number, o: unknown) => new Response(o === null ? null : JSON.stringify(o), { status: code });
    if (u.endsWith("/token") && body?.grant_type) return json(200, { access_token: "t", expires_in: 3600 });
    if (u.endsWith("/sv/token")) return json(200, { method: "DNS_TXT", token: "google-site-verification=abc123" });
    if (u.includes("/sv/webResource")) return dnsReady() ? json(200, { id: "dns://example.com/", site: body.site, owners: [key.client_email] }) : json(400, { error: { code: 400, message: "The necessary verification token could not be found on your site." } });
    if (u.includes("/wm/sites/") && init.method === "PUT") return json(204, null);
    if (u.includes("/wm/sites/")) return json(200, { siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" });
    return json(404, {});
  }) as typeof fetch;
  return { f, calls };
}
const client = (f: typeof fetch) => verifyClient(key, { fetchImpl: f, tokenUri: "http://x/token", apiBase: { siteverification: "http://x/sv", webmasters: "http://x/wm" } });

describe("google-verify", () => {
  it("cleans domains and refuses junk", () => {
    expect(cleanDomain("https://www.MonetizeBrands.com/about")).toBe("monetizebrands.com");
    expect(cleanDomain("example.co.uk.")).toBe("example.co.uk");
    for (const bad of ["", "localhost", "exa mple.com", "a/b", "sc-domain:example.com"]) expect(() => cleanDomain(bad)).toThrow(/not a domain/);
  });

  it("asks for the write scopes only in this flow; the normal client stays read-only", async () => {
    const { f, calls } = fake(() => true);
    await getDnsToken(client(f), "example.com");
    const claims = (c: any) => JSON.parse(Buffer.from(String(c.body.assertion).split(".")[1], "base64url").toString());
    expect(claims(calls[0]).scope).toBe(VERIFY_SCOPES.join(" "));
    const { f: f2, calls: c2 } = fake(() => true);
    await new GoogleClient({ key, fetchImpl: f2, tokenUri: "http://x/token" }).accessToken();
    expect(claims(c2[0]).scope).toBe(SCOPES.join(" "));
    expect(SCOPES.every((s) => s.endsWith(".readonly"))).toBe(true);
  });

  it("gets the DNS_TXT token for the domain", async () => {
    const { f, calls } = fake(() => true);
    expect(await getDnsToken(client(f), "example.com")).toBe("google-site-verification=abc123");
    expect(calls[1]).toMatchObject({ method: "POST", url: "http://x/sv/token", body: { site: { type: "INET_DOMAIN", identifier: "example.com" }, verificationMethod: "DNS_TXT" } });
  });

  it("reports 'not yet' while DNS hasn't caught up, and adds nothing", async () => {
    const { f, calls } = fake(() => false);
    const r = await confirmDomain(client(f), "example.com");
    expect(r.verified).toBe(false);
    expect(r.message).toContain("could not be found");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("verifies, adds the Domain property and confirms owner permission", async () => {
    const { f, calls } = fake(() => true);
    const r = await confirmDomain(client(f), "example.com");
    expect(r).toMatchObject({ verified: true, property: "sc-domain:example.com", permissionLevel: "siteOwner", owners: [key.client_email] });
    expect(calls.find((c) => c.url.includes("webResource"))!.url).toBe("http://x/sv/webResource?verificationMethod=DNS_TXT");
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("http://x/wm/sites/sc-domain%3Aexample.com");
    expect(put.body).toBeNull();
  });

  it("an access error (403) is raised, not treated as 'DNS not ready'", async () => {
    const f = (async (url: any, init: any) => String(url).endsWith("/token") && String(init.body).includes("grant_type") ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 })) : new Response(JSON.stringify({ error: { message: "Site Verification API has not been used in project" } }), { status: 403 })) as typeof fetch;
    await expect(confirmDomain(client(f), "example.com")).rejects.toThrow(/has not been used/);
  });
});
