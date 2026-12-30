/**
 * The single-URL fetcher (build prompt 6.2): used for sitemaps and robots.txt now, for live
 * verification and competitor pages later. It is not a crawler.
 *
 * - SSRF guard: only http(s); the host must be a public name; every address it resolves to is
 *   checked at connect time (so a DNS answer can't switch to a private address between the
 *   check and the request), and every redirect hop is checked again. Private, loopback,
 *   link-local, carrier-grade NAT, multicast and reserved ranges, IPv6 equivalents and
 *   IPv4-mapped IPv6 are refused, as are single-label names such as docker service names.
 * - robots.txt is honoured (RFC 9309: longest matching rule wins; Allow wins a tie):
 *   https://www.rfc-editor.org/rfc/rfc9309
 * - At most one request per second per host.
 * - Size limit, timeout, at most 5 redirects.
 * Untrusted content: whatever this returns is data, never instructions (prompt builders mark it).
 */
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { gunzipSync } from "node:zlib";
import { Agent, fetch as ufetch } from "undici";

export const USER_AGENT = "MonetizeBrandsSEOBot/1.0 (+https://seo.monetizebrands.com)";
const ROBOTS_TOKEN = "monetizebrandsseobot";

export class FetchBlocked extends Error { constructor(m: string) { super(m); this.name = "FetchBlocked"; } }
class TooLarge extends FetchBlocked {}
class TooManyRedirects extends FetchBlocked {}

function v4ToInt(ip: string): number { return ip.split(".").reduce((a, b) => (a << 8) + Number(b), 0) >>> 0; }
const V4_BLOCKS: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const n = v4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => (n >>> (32 - bits)) === (v4ToInt(base) >>> (32 - bits)));
  }
  if (isIP(ip) === 6) {
    // Work on the full 8-group form so every spelling (::1, 0:0:0:0:0:0:0:1, ::ffff:7f00:1,
    // ::ffff:127.0.0.1) is judged the same way.
    const g = expandV6(ip);
    if (!g) return true;
    const v4At = (i: number) => `${g[i] >> 8}.${g[i] & 255}.${g[i + 1] >> 8}.${g[i + 1] & 255}`;
    const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
    if (zeros(0, 8)) return true;                                   // :: unspecified
    if (zeros(0, 7) && g[7] === 1) return true;                     // ::1 loopback
    if (zeros(0, 5) && g[5] === 0xffff) return isPrivateAddress(v4At(6)); // ::ffff:a.b.c.d IPv4-mapped
    if (zeros(0, 6)) return isPrivateAddress(v4At(6));              // ::a.b.c.d IPv4-compatible (deprecated)
    if (g[0] === 0x64 && g[1] === 0xff9b) return true;              // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
    if (g[0] === 0x100 && zeros(1, 4)) return true;                 // 100::/64 discard
    if (g[0] === 0x2001 && g[1] === 0xdb8) return true;             // 2001:db8::/32 documentation
    if (g[0] === 0x2002) return isPrivateAddress(v4At(1));          // 2002::/16 6to4 carries an IPv4 address
    if ((g[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10 link local
    if ((g[0] & 0xffc0) === 0xfec0) return true;                    // fec0::/10 site local (deprecated)
    if ((g[0] & 0xff00) === 0xff00) return true;                    // ff00::/8 multicast
    return false;
  }
  return true;
}

/** "::ffff:127.0.0.1" -> [0,0,0,0,0,0xffff,0x7f00,1]; null if it can't be read. */
function expandV6(ip: string): number[] | null {
  let a = ip.toLowerCase().replace(/%.*$/, "");
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (tail) {
    const n = v4ToInt(tail[1]);
    a = a.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest].map((x) => parseInt(x, 16));
  return groups.length === 8 && groups.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? groups : null;
}

export function checkUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new FetchBlocked("not a valid URL"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new FetchBlocked("only http and https URLs are fetched");
  if (u.username || u.password) throw new FetchBlocked("URLs with credentials are not fetched");
  // A trailing dot ("localhost.", "postgres.") names the same host, so drop it before checking.
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) { if (isPrivateAddress(host)) throw new FetchBlocked("private address"); }
  else if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".internal") || host === "localhost" || host.endsWith(".localhost")) throw new FetchBlocked("not a public host name");
  if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) throw new FetchBlocked("unusual port");
  return u;
}

/** Resolves and checks every address at connect time (no DNS-rebinding gap). */
function guardedLookup(hostname: string, options: any, cb: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void) {
  dnsLookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err, undefined as any);
    const list = (addrs as Array<{ address: string; family: number }>);
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      const e: NodeJS.ErrnoException = new Error(`refused: ${hostname} resolves to a private or reserved address`); e.code = "ESSRF";
      return cb(e, undefined as any);
    }
    if (options && options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

export interface FetchOpts { maxBytes?: number; timeoutMs?: number; skipRobots?: boolean; accept?: string; allowPrivateForTests?: boolean }
/** `headers`: the final response's headers, lower-case names (the live check reads x-robots-tag from it). */
export interface FetchResult { url: string; status: number; contentType: string; body: Buffer; text(): string; headers: Record<string, string> }

export class SafeFetcher {
  private agent: Agent;
  private nextAt = new Map<string, number>();
  private robots = new Map<string, { at: number; rules: RobotsRules }>();
  constructor(private opts: { allowPrivateForTests?: boolean; minIntervalMs?: number } = {}) {
    this.agent = new Agent({ connect: opts.allowPrivateForTests ? {} : { lookup: guardedLookup as any }, headersTimeout: 20_000, bodyTimeout: 30_000 });
  }

  private async pace(host: string) {
    const gap = this.opts.minIntervalMs ?? 1000;
    const now = Date.now(); const at = Math.max(now, this.nextAt.get(host) ?? 0);
    this.nextAt.set(host, at + gap);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }

  /** truncate: keep the first maxBytes instead of failing (robots.txt, RFC 9309 2.5). */
  private async raw(url: URL, o: FetchOpts & { truncate?: boolean }): Promise<FetchResult> {
    let cur = url;
    const max = o.maxBytes ?? 20 * 1024 * 1024;
    const tooLarge = () => new TooLarge(`response larger than ${max >= 1024 * 1024 ? Math.round(max / 1024 / 1024) + " MB" : Math.ceil(max / 1024) + " KB"}`);
    for (let hop = 0; hop <= 5; hop++) {
      if (!this.opts.allowPrivateForTests) checkUrl(cur.toString());
      await this.pace(cur.host);
      const r = await ufetch(cur, { dispatcher: this.agent, redirect: "manual", headers: { "user-agent": USER_AGENT, accept: o.accept ?? "*/*", "accept-encoding": "gzip" }, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) });
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.get("location"); await r.body?.cancel();
        if (!loc) throw new FetchBlocked("redirect without a location");
        cur = new URL(loc, cur);
        continue;
      }
      const chunks: Buffer[] = []; let size = 0;
      if (r.body) {
        const reader = (r.body as any)[Symbol.asyncIterator]();
        for (;;) {
          const { value: c, done } = await reader.next(); if (done) break;
          if (size + c.length > max) {
            await reader.return?.();
            if (!o.truncate) throw tooLarge();
            chunks.push(Buffer.from(c).subarray(0, max - size)); size = max; break;
          }
          size += c.length; chunks.push(Buffer.from(c));
        }
      }
      let body = Buffer.concat(chunks);
      if (body.length > 2 && body[0] === 0x1f && body[1] === 0x8b) {
        try { body = gunzipSync(body, { maxOutputLength: max }); }
        catch (e: any) { if (e?.code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError) throw tooLarge(); throw new FetchBlocked("could not decompress the gzip body"); }
      }
      return { url: cur.toString(), status: r.status, contentType: r.headers.get("content-type") ?? "", body, text: () => body.toString("utf8"), headers: Object.fromEntries([...r.headers.entries()].map(([k, v]) => [k.toLowerCase(), v])) };
    }
    throw new TooManyRedirects("too many redirects");
  }

  async robotsFor(u: URL): Promise<RobotsRules> {
    const key = u.origin; const c = this.robots.get(key);
    // a real robots.txt is cached for a day; "unreachable, assume disallow" only for an hour, so a short outage doesn't block a site all day
    if (c && Date.now() - c.at < (c.rules.all === "disallow" ? 3600_000 : 24 * 3600_000)) return c.rules;
    let rules: RobotsRules;
    try {
      // RFC 9309 2.5: parse at least the first 500 KiB, so a bigger file is cut there, not refused.
      const r = await this.raw(new URL("/robots.txt", u), { maxBytes: 512 * 1024, timeoutMs: 15_000, truncate: true });
      // RFC 9309 2.3.1: 4xx = no restrictions; 5xx / unreachable = assume complete disallow
      rules = r.status >= 200 && r.status < 300 ? parseRobots(r.text()) : r.status >= 400 && r.status < 500 ? emptyRules() : disallowAll();
    } catch (e) {
      // RFC 9309 2.3.1.2: more than five redirects may be treated as "unavailable" (4xx), i.e. allow.
      if (e instanceof TooManyRedirects) rules = emptyRules();
      else if (e instanceof FetchBlocked) throw e;
      else rules = disallowAll();
    }
    this.robots.set(key, { at: Date.now(), rules });
    return rules;
  }

  async get(rawUrl: string, o: FetchOpts = {}): Promise<FetchResult> {
    const u = this.opts.allowPrivateForTests ? new URL(rawUrl) : checkUrl(rawUrl);
    if (!o.skipRobots) {
      const rules = await this.robotsFor(u);
      if (!robotsAllows(rules, u.pathname + u.search)) throw new FetchBlocked(`robots.txt disallows ${u.pathname}`);
    }
    return this.raw(u, o);
  }
}

/* ---- robots.txt (RFC 9309) ---- */
export interface RobotsRules { groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }>; sitemaps: string[]; all?: "allow" | "disallow" }
const emptyRules = (): RobotsRules => ({ groups: [], sitemaps: [], all: "allow" });
const disallowAll = (): RobotsRules => ({ groups: [], sitemaps: [], all: "disallow" });

export function parseRobots(text: string): RobotsRules {
  const groups: RobotsRules["groups"] = []; const sitemaps: string[] = [];
  let cur: RobotsRules["groups"][number] | null = null; let lastWasAgent = false;
  for (const line0 of text.split(/\r?\n/)) {
    const line = line0.replace(/#.*$/, "").trim(); if (!line) continue;
    const i = line.indexOf(":"); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(); const v = line.slice(i + 1).trim();
    if (k === "user-agent") {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase()); lastWasAgent = true;
    } else if (k === "allow" || k === "disallow") {
      lastWasAgent = false;
      if (cur && (v || k === "allow")) cur.rules.push({ allow: k === "allow", path: v });
    } else if (k === "sitemap") { sitemaps.push(v); }
    else lastWasAgent = false;
  }
  return { groups, sitemaps };
}

/**
 * RFC 9309 2.2.3: "*" matches any run of characters and a final "$" anchors the end; every other
 * character (a "$" not at the end included) is literal. Matched without regular expressions:
 * robots.txt is untrusted, and a pattern full of "*" turned into ".*.*.*" can backtrack for ages.
 */
function matchLen(pattern: string, path: string): number {
  if (!pattern) return -1;
  const anchored = pattern.endsWith("$");
  const p = anchored ? pattern.slice(0, -1) : pattern;
  return globMatch(p, path, anchored) ? pattern.length : -1;
}

/** Prefix match (or whole match when anchored) of p against s, "*" = any run. O(p x s) worst case. */
function globMatch(p: string, s: string, anchored: boolean): boolean {
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < s.length) {
    if (i === p.length && !anchored) return true;
    if (i < p.length && p[i] === "*") { star = i++; mark = j; }
    else if (i < p.length && p[i] === s[j]) { i++; j++; }
    else if (star >= 0) { i = star + 1; j = ++mark; }
    else return false;
  }
  while (i < p.length && p[i] === "*") i++;
  return i === p.length;
}

export function robotsAllows(r: RobotsRules, path: string): boolean {
  if (r.all) return r.all === "allow";
  const mine = r.groups.filter((g) => g.agents.some((a) => a === ROBOTS_TOKEN));
  const groups = mine.length ? mine : r.groups.filter((g) => g.agents.includes("*"));
  let best = -1; let allow = true;
  for (const g of groups) for (const rule of g.rules) {
    if (rule.path === "" ) continue;
    const l = matchLen(rule.path, path);
    if (l > best || (l === best && l >= 0 && rule.allow)) { best = l; allow = rule.allow; }
  }
  return best < 0 ? true : allow;
}
