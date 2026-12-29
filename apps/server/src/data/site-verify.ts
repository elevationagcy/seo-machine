/**
 * One-off: make the agency service account a verified owner of a client's domain, for when
 * Search Console's "Add user" screen refuses the service-account email ("email not found";
 * a Google-side problem with newer service accounts, reported 2026:
 * https://discuss.google.dev/t/problem-with-new-service-accounts/362176).
 *
 * Steps (Site Verification API v1, https://developers.google.com/site-verification/v1/invoking):
 *   1. POST /siteVerification/v1/token  {site:{type:"INET_DOMAIN", identifier:<domain>}, verificationMethod:"DNS_TXT"}
 *      -> {method, token}. The token is the data of a TXT record the domain's owner adds in DNS.
 *      https://developers.google.com/site-verification/v1/webResource/getToken (DNS_TXT: domains only)
 *   2. POST /siteVerification/v1/webResource?verificationMethod=DNS_TXT  {site:{type, identifier}}
 *      -> the verified resource with its owners. Google checks DNS for the token first.
 *      https://developers.google.com/site-verification/v1/webResource/insert
 *   3. PUT /webmasters/v3/sites/sc-domain%3A<domain>  (no body) adds the Domain property to the
 *      service account's own Search Console.  https://developers.google.com/webmaster-tools/v1/sites/add
 *   4. GET /webmasters/v3/sites/sc-domain%3A<domain> -> {siteUrl, permissionLevel}; expect siteOwner.
 *      https://developers.google.com/webmaster-tools/v1/sites/get
 *
 * Scopes: this command alone signs in with `siteverification` and `webmasters` (read/write),
 * because verifying and adding a property are writes. The running server keeps its two read-only
 * scopes (D-032). Being a verified owner is a higher permission than the "Full user" the Add-user
 * screen would have given; the server still only ever reads. Removing the TXT record later
 * removes the ownership.
 */
import { GoogleClient, GoogleError, type ServiceAccountKey } from "./google.js";

export const VERIFY_SCOPES = ["https://www.googleapis.com/auth/siteverification", "https://www.googleapis.com/auth/webmasters"];

export function verifyClient(key: ServiceAccountKey, opts: { fetchImpl?: typeof fetch; tokenUri?: string; apiBase?: { webmasters?: string; siteverification?: string } } = {}): GoogleClient {
  return new GoogleClient({ key, scopes: VERIFY_SCOPES, fetchImpl: opts.fetchImpl, tokenUri: opts.tokenUri, apiBase: opts.apiBase });
}

/** "https://www.Example.com/x" -> "example.com". Throws on anything that isn't a plain registrable-looking domain. */
export function cleanDomain(input: string): string {
  const d = String(input ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) || d.length > 253) throw new Error(`"${input}" is not a domain name (expected something like example.com)`);
  return d;
}

export async function getDnsToken(g: GoogleClient, domain: string): Promise<string> {
  const j = await g.call("POST", `${g.bases.siteverification}/token`, { site: { type: "INET_DOMAIN", identifier: domain }, verificationMethod: "DNS_TXT" });
  if (!j.token || typeof j.token !== "string") throw new Error("Google returned no verification token");
  return j.token;
}

export interface VerifyResult { verified: boolean; owners: string[]; property: string; permissionLevel: string | null; message: string }

/** Asks Google to check the TXT record. Returns verified:false (with Google's reason) while DNS hasn't caught up. */
export async function confirmDomain(g: GoogleClient, domain: string): Promise<VerifyResult> {
  const property = `sc-domain:${domain}`;
  let owners: string[] = [];
  try {
    const j = await g.call("POST", `${g.bases.siteverification}/webResource?verificationMethod=DNS_TXT`, { site: { type: "INET_DOMAIN", identifier: domain } });
    owners = Array.isArray(j.owners) ? j.owners.map(String) : [];
  } catch (e) {
    if (e instanceof GoogleError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403) return { verified: false, owners, property, permissionLevel: null, message: e.message };
    throw e;
  }
  const site = `${g.bases.webmasters}/sites/${encodeURIComponent(property)}`;
  await g.call("PUT", site);
  const got = await g.call("GET", site);
  const level = typeof got.permissionLevel === "string" ? got.permissionLevel : null;
  return { verified: true, owners, property, permissionLevel: level, message: level === "siteOwner" ? "verified owner" : `added, but Google reports permission "${level ?? "unknown"}"` };
}
