/**
 * Unit tests for the Phase 2 data connectors: fetcher (SSRF guard, robots.txt, limits), sitemap,
 * Google (JWT sign-in, Search Console, GA4, PageSpeed) and DataForSEO. No databases, no outside
 * network: local HTTP servers on 127.0.0.1, fake fetch functions, and a mocked DNS for the
 * connect-time (DNS rebinding) guard.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { gzipSync } from "node:zlib";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { MockAgent } from "undici";

// Fake DNS answers for the connect-time guard; anything else goes to the real resolver.
const FAKE_DNS = vi.hoisted(() => ({
  "rebind.example.com": [{ address: "127.0.0.1", family: 4 }],
  "mixed.example.com": [{ address: "93.184.216.34", family: 4 }, { address: "10.1.2.3", family: 4 }],
  "v6loop.example.com": [{ address: "::1", family: 6 }],
  "mapped.example.com": [{ address: "::ffff:169.254.169.254", family: 6 }],
} as Record<string, Array<{ address: string; family: number }>>));
vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const lookup = (host: string, opts: any, cb?: any) => {
    if (typeof opts === "function") { cb = opts; opts = {}; }
    const fake = FAKE_DNS[host];
    if (!fake) return (real.lookup as any)(host, opts, cb);
    process.nextTick(() => (opts?.all ? cb(null, fake) : cb(null, fake[0].address, fake[0].family)));
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

import { isPrivateAddress, checkUrl, SafeFetcher, FetchBlocked, parseRobots, robotsAllows, USER_AGENT } from "../src/data/fetcher.js";
import { parseSitemapXml, readSitemaps } from "../src/data/sitemap.js";
import { GoogleClient, GoogleError, SCOPES, gscQuery, inspectUrl, isIndexed, ga4Report, pagespeed } from "../src/data/google.js";
import { DataForSeo, DfsError, readSerp, type SerpItem } from "../src/data/dataforseo.js";
import { startServer, json, fakeFetch, fakeSitemapFetcher, urlset, sitemapindex, type TestServer } from "./helpers/data-fakes.js";

afterEach(() => { vi.useRealTimers(); });

/** Runs a promise that waits on (fake) timers to the end, then returns its settled outcome. */
async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: any }> {
  const out = p.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));
  await vi.runAllTimersAsync();
  return out;
}

/* ================================================================== fetcher: address checks */
describe("isPrivateAddress", () => {
  it.each([
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "127.0.0.1", "127.8.9.10", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "100.64.0.1", "100.127.255.254", "192.0.0.8", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9",
    "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
  ])("refuses IPv4 %s", (ip) => expect(isPrivateAddress(ip)).toBe(true));

  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "11.0.0.1", "192.169.0.1", "223.255.255.255"])(
    "allows public IPv4 %s", (ip) => expect(isPrivateAddress(ip)).toBe(false));

  it.each([
    "::1", "::", "0:0:0:0:0:0:0:1", "0:0:0:0:0:0:0:0", "fc00::1", "fd12:3456:789a::1", "fe80::1", "fe80::1%eth0", "febf::1", "fec0::1", "ff02::1", "ff00::",
    "2001:db8::1", "2001:0db8:85a3::8a2e:370:7334", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a00:1", "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:7f00:1", "::127.0.0.1", "64:ff9b::a00:1", "64:ff9b::808:808", "100::1", "2002:7f00:1::1", "2002:c0a8:101::1",
  ])("refuses IPv6 %s", (ip) => expect(isPrivateAddress(ip)).toBe(true));

  it.each(["2606:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:82a::200e", "::ffff:8.8.8.8", "::ffff:808:808", "2002:808:808::1"])(
    "allows public IPv6 %s", (ip) => expect(isPrivateAddress(ip)).toBe(false));

  it("refuses anything that is not an IP address", () => {
    expect(isPrivateAddress("example.com")).toBe(true);
    expect(isPrivateAddress("")).toBe(true);
    expect(isPrivateAddress("1.2.3")).toBe(true);
  });
});

describe("checkUrl", () => {
  it.each([
    ["not a url", /valid URL/],
    ["ftp://example.com/file", /only http/],
    ["file:///etc/passwd", /only http/],
    ["javascript:alert(1)", /only http/],
    ["gopher://example.com/", /only http/],
    ["http://user:pw@example.com/", /credentials/],
    ["https://user@example.com/", /credentials/],
    ["http://localhost/", /public host/],
    ["http://localhost./", /public host/],
    ["http://LOCALHOST/", /public host/],
    ["http://app.localhost/", /public host/],
    ["http://postgres/", /public host/],
    ["http://postgres./", /public host/],
    ["http://redis:6379/", /public host|port/],
    ["http://api:3000/", /public host|port/],
    ["http://printer.local/", /public host/],
    ["http://db.internal/", /public host/],
    ["http://metadata.google.internal/computeMetadata/v1/", /public host/],
    ["http://127.0.0.1/", /private/],
    ["http://10.0.0.5/", /private/],
    ["http://169.254.169.254/latest/meta-data/", /private/],
    ["http://0x7f.1/", /private/],        // WHATWG URL turns this into 127.0.0.1
    ["http://2130706433/", /private/],    // decimal form of 127.0.0.1
    ["http://0.0.0.0/", /private/],
    ["http://[::1]/", /private/],
    ["http://[::]/", /private/],
    ["http://[::ffff:127.0.0.1]/", /private/],
    ["http://[0:0:0:0:0:ffff:7f00:1]/", /private/],
    ["http://[fd00::1]/", /private/],
    ["https://example.com:22/", /port/],
    ["https://example.com:6379/", /port/],
    ["http://example.com:5432/", /port/],
  ])("refuses %s", (url, why) => {
    expect(() => checkUrl(url)).toThrow(FetchBlocked);
    expect(() => checkUrl(url)).toThrow(why);
  });

  it.each(["https://example.com/", "https://www.example.com/a/b?c=d#e", "http://example.com/", "http://example.com:8080/x", "https://example.com:8443/", "https://example.com:443/", "https://8.8.8.8/", "https://[2606:4700::1111]/", "https://sub.domain.co.uk/sitemap.xml"])(
    "accepts %s", (url) => expect(checkUrl(url)).toBeInstanceOf(URL));
});

/* ================================================================== fetcher: guard on (no test mode) */
describe("SafeFetcher with the guard on", () => {
  it("refuses private literals before connecting", async () => {
    const s = await startServer((_q, res) => res.end("secret"));
    try {
      const f = new SafeFetcher({ minIntervalMs: 0 });
      await expect(f.get(s.base + "/", { skipRobots: true })).rejects.toThrow(FetchBlocked);
      await expect(f.get(s.base + "/")).rejects.toThrow(FetchBlocked);
      await expect(f.get(`http://localhost:${s.port}/`)).rejects.toThrow(FetchBlocked);
      await expect(f.get("http://127.0.0.1/")).rejects.toThrow(/private/);
      expect(s.hits).toHaveLength(0);
    } finally { await s.close(); }
  });

  it.each(["rebind.example.com", "mixed.example.com", "v6loop.example.com", "mapped.example.com"])(
    "refuses %s at connect time because DNS answers with a private address", async (host) => {
      const f = new SafeFetcher({ minIntervalMs: 0 });
      const err = await f.get(`http://${host}/`, { skipRobots: true, timeoutMs: 5000 }).then(() => null, (e) => e);
      expect(err).toBeTruthy();
      const chain = [err, err?.cause, err?.cause?.cause].filter(Boolean);
      expect(chain.some((e: any) => e.code === "ESSRF" || /resolves to a private or reserved address/.test(String(e.message)))).toBe(true);
    });

  it("a rebinding host gets no robots.txt either: robots is unreachable, so the page is disallowed", async () => {
    const f = new SafeFetcher({ minIntervalMs: 0 });
    await expect(f.get("http://rebind.example.com/page", { timeoutMs: 5000 })).rejects.toThrow(/robots\.txt disallows/);
  });

  it("re-checks every redirect hop: a public page redirecting to a private address is refused", async () => {
    const targets = ["http://127.0.0.1/admin", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://postgres:5432/", "http://localhost./", "http://10.0.0.1:8080/"];
    for (const target of targets) {
      const mock = new MockAgent(); mock.disableNetConnect();
      mock.get("https://example.com").intercept({ path: "/start" }).reply(302, "", { headers: { location: target } });
      const f = new SafeFetcher({ minIntervalMs: 0 });
      (f as any).agent = mock;
      await expect(f.get("https://example.com/start", { skipRobots: true }), target).rejects.toThrow(FetchBlocked);
      await mock.close();
    }
  });

  it("follows a redirect to another public host", async () => {
    const mock = new MockAgent(); mock.disableNetConnect();
    mock.get("https://example.com").intercept({ path: "/start" }).reply(301, "", { headers: { location: "https://www.example.org/end" } });
    mock.get("https://www.example.org").intercept({ path: "/end" }).reply(200, "landed", { headers: { "content-type": "text/plain" } });
    const f = new SafeFetcher({ minIntervalMs: 0 });
    (f as any).agent = mock;
    const r = await f.get("https://example.com/start", { skipRobots: true });
    expect(r.status).toBe(200); expect(r.text()).toBe("landed"); expect(r.url).toBe("https://www.example.org/end");
    await mock.close();
  });
});

/* ================================================================== fetcher: local server (test mode) */
describe("SafeFetcher against a local server", () => {
  let s: TestServer;
  const big = "x".repeat(10_000);
  const bombGz = gzipSync(Buffer.alloc(300_000, 0x41));
  const xml = urlset([["https://example.com/a", "2024-01-01"]]);
  beforeAll(async () => {
    s = await startServer((req, res) => {
      const u = new URL(req.url!, "http://x");
      const hop = /^\/hop\/(\d+)$/.exec(u.pathname);
      if (u.pathname === "/robots.txt") { res.statusCode = 404; return res.end(); }
      if (hop) { const n = Number(hop[1]); if (n === 0) return res.end("done"); res.statusCode = 302; res.setHeader("location", `/hop/${n - 1}`); return res.end(); }
      if (u.pathname === "/noloc") { res.statusCode = 302; return res.end(); }
      if (u.pathname === "/rel") { res.statusCode = 301; res.setHeader("location", "../hop/0"); return res.end(); }
      if (u.pathname === "/big") return res.end(big);
      if (u.pathname === "/bomb.gz") { res.setHeader("content-type", "application/gzip"); return res.end(bombGz); }
      if (u.pathname === "/sitemap.xml.gz") { res.setHeader("content-type", "application/gzip"); return res.end(gzipSync(xml)); }
      if (u.pathname === "/encoded") { res.setHeader("content-encoding", "gzip"); res.setHeader("content-type", "application/xml"); return res.end(gzipSync(xml)); }
      if (u.pathname === "/headers") return res.end("ok");
      res.end("page " + u.pathname);
    });
  });
  afterAll(async () => { await s.close(); });

  it("sends the bot user agent and asks for gzip", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    await f.get(s.base + "/headers", { skipRobots: true, accept: "application/xml" });
    const h = s.hits.find((x) => x.path === "/headers")!;
    expect(h.headers["user-agent"]).toBe(USER_AGENT);
    expect(h.headers["accept"]).toBe("application/xml");
    expect(String(h.headers["accept-encoding"])).toContain("gzip");
  });

  it("follows up to 5 redirects and refuses the 6th", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    const r = await f.get(s.base + "/hop/5", { skipRobots: true });
    expect(r.text()).toBe("done"); expect(r.url).toBe(s.base + "/hop/0");
    await expect(f.get(s.base + "/hop/6", { skipRobots: true })).rejects.toThrow(/too many redirects/);
  });

  it("resolves relative redirects and refuses a redirect without a location", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    expect((await f.get(s.base + "/rel", { skipRobots: true })).text()).toBe("done");
    await expect(f.get(s.base + "/noloc", { skipRobots: true })).rejects.toThrow(/without a location/);
  });

  it("enforces maxBytes on the body", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    await expect(f.get(s.base + "/big", { skipRobots: true, maxBytes: 1000 })).rejects.toThrow(FetchBlocked);
    await expect(f.get(s.base + "/big", { skipRobots: true, maxBytes: 1000 })).rejects.toThrow(/larger than 1 KB/);
    expect((await f.get(s.base + "/big", { skipRobots: true, maxBytes: 10_000 })).body.length).toBe(10_000);
  });

  it("enforces maxBytes after gunzip (a small gzip that inflates past the limit is refused)", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    expect(bombGz.length).toBeLessThan(50_000);
    await expect(f.get(s.base + "/bomb.gz", { skipRobots: true, maxBytes: 50_000 })).rejects.toThrow(FetchBlocked);
    expect((await f.get(s.base + "/bomb.gz", { skipRobots: true, maxBytes: 400_000 })).body.length).toBe(300_000);
  });

  it("unpacks gzip bodies (.xml.gz files and Content-Encoding: gzip)", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    expect((await f.get(s.base + "/sitemap.xml.gz", { skipRobots: true })).text()).toBe(xml);
    expect((await f.get(s.base + "/encoded", { skipRobots: true })).text()).toBe(xml);
  });

  it("paces requests to one host (minIntervalMs) but not across hosts", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 150 });
    const t0 = Date.now();
    await f.get(s.base + "/p1", { skipRobots: true });
    await f.get(s.base + "/p2", { skipRobots: true });
    await f.get(s.base + "/p3", { skipRobots: true });
    const times = ["/p1", "/p2", "/p3"].map((p) => s.hits.find((h) => h.path === p)!.at);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(140);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(140);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    // another host (localhost:port is a different host key from 127.0.0.1:port) is not held back
    const t1 = Date.now();
    await f.get(`http://localhost:${s.port}/other`, { skipRobots: true });
    expect(Date.now() - t1).toBeLessThan(140);
  });

  it("paces concurrent requests too", async () => {
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 100 });
    const t0 = Date.now();
    await Promise.all(["/c1", "/c2", "/c3"].map((p) => f.get(s.base + p, { skipRobots: true })));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
  });
});

/* ================================================================== robots.txt */
describe("parseRobots + robotsAllows (RFC 9309)", () => {
  const allows = (txt: string, path: string) => robotsAllows(parseRobots(txt), path);

  it("longest match wins", () => {
    const t = "User-agent: *\nDisallow: /\nAllow: /public\nDisallow: /public/secret";
    expect(allows(t, "/")).toBe(false);
    expect(allows(t, "/private")).toBe(false);
    expect(allows(t, "/public/page")).toBe(true);
    expect(allows(t, "/public/secret/x")).toBe(false);
  });

  it("Allow wins a tie, whatever the order", () => {
    expect(allows("User-agent: *\nDisallow: /folder\nAllow: /folder", "/folder/page")).toBe(true);
    expect(allows("User-agent: *\nAllow: /folder\nDisallow: /folder", "/folder/page")).toBe(true);
    expect(allows("User-agent: *\nAllow: /page\nDisallow: /*.htm", "/page.htm")).toBe(false); // longer pattern wins
  });

  it("* matches any run of characters and a final $ anchors the end", () => {
    const t = "User-agent: *\nDisallow: /*.php$\nDisallow: /fish*\nDisallow: /a$b";
    expect(allows(t, "/index.php")).toBe(false);
    expect(allows(t, "/dir/x.php")).toBe(false);
    expect(allows(t, "/index.php?x=1")).toBe(true);
    expect(allows(t, "/index.php5")).toBe(true);
    expect(allows(t, "/fish")).toBe(false);
    expect(allows(t, "/fish.html")).toBe(false);
    expect(allows(t, "/Fish")).toBe(true); // paths are case sensitive
    expect(allows(t, "/a$b/c")).toBe(false); // a $ that is not at the end is a literal character
    expect(allows(t, "/ab")).toBe(true);
    expect(allows("User-agent: *\nDisallow: /*?", "/search?q=1")).toBe(false);
    expect(allows("User-agent: *\nDisallow: /*?", "/search")).toBe(true);
    expect(allows("User-agent: *\nDisallow: /a.c", "/abc")).toBe(true); // "." is literal
  });

  it("a pattern full of * cannot hang the matcher", () => {
    const t = "User-agent: *\nDisallow: /" + "*a".repeat(40) + "b";
    const t0 = Date.now();
    expect(allows(t, "/" + "a".repeat(20_000))).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("our own group beats *, matched case-insensitively", () => {
    const t = "User-agent: *\nDisallow: /\n\nUser-agent: MonetizeBrandsSEOBot\nDisallow: /nope";
    expect(allows(t, "/page")).toBe(true);
    expect(allows(t, "/nope")).toBe(false);
    expect(allows("User-agent: googlebot\nDisallow: /", "/page")).toBe(true); // no group for us or *
    expect(allows("User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /x", "/page")).toBe(true);
  });

  it("consecutive user-agent lines share one group; groups for the same agent are merged", () => {
    const t = "User-agent: googlebot\nUser-agent: monetizebrandsseobot\nDisallow: /x\n\nUser-agent: bingbot\nDisallow: /y";
    expect(allows(t, "/x")).toBe(false);
    expect(allows(t, "/y")).toBe(true);
    const r = parseRobots(t);
    expect(r.groups[0].agents).toEqual(["googlebot", "monetizebrandsseobot"]);
    const merged = "User-agent: monetizebrandsseobot\nDisallow: /a\n\nUser-agent: other\nDisallow: /z\n\nUser-agent: monetizebrandsseobot\nDisallow: /b";
    expect(allows(merged, "/a")).toBe(false);
    expect(allows(merged, "/b")).toBe(false);
    expect(allows(merged, "/z")).toBe(true);
  });

  it("an empty Disallow allows everything", () => {
    expect(allows("User-agent: *\nDisallow:", "/anything")).toBe(true);
    expect(allows("User-agent: *\nDisallow: \nAllow:", "/")).toBe(true);
    expect(allows("", "/x")).toBe(true);
  });

  it("collects Sitemap lines anywhere, ignores comments, CRLF and rules before any group", () => {
    const t = "Sitemap: https://example.com/sitemap_index.xml\r\nDisallow: /orphan # no group yet\r\n# comment\r\nUser-agent: * # everyone\r\nSITEMAP: https://example.com/news.xml\r\nDisallow: /tmp/ # temp\r\n";
    const r = parseRobots(t);
    expect(r.sitemaps).toEqual(["https://example.com/sitemap_index.xml", "https://example.com/news.xml"]);
    expect(robotsAllows(r, "/orphan")).toBe(true);
    expect(robotsAllows(r, "/tmp/x")).toBe(false);
    expect(robotsAllows(r, "/tmp")).toBe(true);
  });

  it("the all-allow and all-disallow shortcuts", () => {
    expect(robotsAllows({ groups: [], sitemaps: [], all: "allow" }, "/x")).toBe(true);
    expect(robotsAllows({ groups: [], sitemaps: [], all: "disallow" }, "/x")).toBe(false);
  });
});

describe("SafeFetcher robots.txt handling", () => {
  async function robotsServer(robots: (res: any) => void) {
    return startServer((req, res) => {
      if (req.url!.split("?")[0] === "/robots.txt") return robots(res);
      if (/^\/loop\//.test(req.url!)) { res.statusCode = 302; res.setHeader("location", "/robots.txt"); return res.end(); }
      res.end("page");
    });
  }

  it("4xx robots.txt = allow all", async () => {
    const s = await robotsServer((res) => { res.statusCode = 404; res.end(); });
    try {
      const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
      expect((await f.get(s.base + "/anything")).status).toBe(200);
    } finally { await s.close(); }
  });

  it("5xx robots.txt = disallow all; get throws FetchBlocked", async () => {
    const s = await robotsServer((res) => { res.statusCode = 503; res.end(); });
    try {
      const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
      await expect(f.get(s.base + "/anything")).rejects.toThrow(FetchBlocked);
      await expect(f.get(s.base + "/anything")).rejects.toThrow(/robots\.txt disallows/);
      expect(s.hits.filter((h) => h.path === "/anything")).toHaveLength(0);
      expect((await f.get(s.base + "/anything", { skipRobots: true })).status).toBe(200);
    } finally { await s.close(); }
  });

  it("applies the rules, checks the query string and caches robots.txt per origin", async () => {
    const s = await robotsServer((res) => res.end("User-agent: *\nDisallow: /private\nDisallow: /*?session=\nSitemap: https://example.com/s.xml"));
    try {
      const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
      await expect(f.get(s.base + "/private/x")).rejects.toThrow(/robots\.txt disallows \/private\/x/);
      await expect(f.get(s.base + "/list?session=1")).rejects.toThrow(FetchBlocked);
      expect((await f.get(s.base + "/public")).text()).toBe("page");
      expect((await f.robotsFor(new URL(s.base))).sitemaps).toEqual(["https://example.com/s.xml"]);
      expect(s.hits.filter((h) => h.path === "/robots.txt")).toHaveLength(1);
    } finally { await s.close(); }
  });

  it("more than five robots.txt redirects counts as unavailable (allow), per RFC 9309 2.3.1.2", async () => {
    let n = 0;
    const s = await robotsServer((res) => { res.statusCode = 302; res.setHeader("location", `/robots.txt?${++n}`); res.end(); });
    try {
      const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
      expect((await f.get(s.base + "/page")).status).toBe(200);
      expect(s.hits.filter((h) => h.path.startsWith("/robots.txt")).length).toBe(6); // first request + 5 redirects
    } finally { await s.close(); }
  });

  it("a robots.txt over the size limit is cut at 512 KiB and still parsed (RFC 9309 2.5)", async () => {
    const s = await robotsServer((res) => res.end("User-agent: *\nDisallow: /secret\n" + "#".repeat(700_000) + "\nDisallow: /late"));
    try {
      const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
      await expect(f.get(s.base + "/secret")).rejects.toThrow(/robots\.txt disallows/);
      expect((await f.get(s.base + "/late")).status).toBe(200);
    } finally { await s.close(); }
  });

  it("an unreachable robots.txt = disallow all", async () => {
    const s = await robotsServer((res) => res.end(""));
    const base = s.base; await s.close();
    const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
    expect(robotsAllows(await f.robotsFor(new URL(base)), "/")).toBe(false);
  });
});

/* ================================================================== sitemap */
describe("parseSitemapXml", () => {
  it("reads a urlset with the default namespace, trims, decodes entities, lastmod optional", () => {
    const p = parseSitemapXml(`<?xml version="1.0"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
      <url><loc> https://example.com/a?x=1&amp;y=2 </loc><lastmod>2024-05-01T10:00:00+00:00</lastmod><image:image><image:loc>https://example.com/i.png</image:loc></image:image></url>
      <url><loc>https://example.com/b</loc></url>
      <url><lastmod>2024-01-01</lastmod></url>
    </urlset>`);
    expect(p.children).toEqual([]);
    expect(p.urls).toEqual([
      { loc: "https://example.com/a?x=1&y=2", lastmod: "2024-05-01T10:00:00+00:00" },
      { loc: "https://example.com/b", lastmod: null },
    ]);
  });

  it("reads a urlset with a namespace prefix", () => {
    const p = parseSitemapXml(`<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:url><sm:loc>https://example.com/p</sm:loc><sm:lastmod>2024-02-02</sm:lastmod></sm:url><sm:url><sm:loc>https://example.com/q</sm:loc></sm:url></sm:urlset>`);
    expect(p.urls).toEqual([{ loc: "https://example.com/p", lastmod: "2024-02-02" }, { loc: "https://example.com/q", lastmod: null }]);
  });

  it("reads a single url element", () => {
    expect(parseSitemapXml(urlset([["https://example.com/only"]])).urls).toEqual([{ loc: "https://example.com/only", lastmod: null }]);
  });

  it("reads a sitemapindex (one or many children)", () => {
    expect(parseSitemapXml(sitemapindex(["https://example.com/s1.xml", "https://example.com/s2.xml"]))).toEqual({ urls: [], children: ["https://example.com/s1.xml", "https://example.com/s2.xml"] });
    expect(parseSitemapXml(sitemapindex(["https://example.com/s1.xml"])).children).toEqual(["https://example.com/s1.xml"]);
  });

  it("gives nothing for empty, HTML or non-sitemap XML", () => {
    for (const x of ["", "<urlset></urlset>", "<html><body>404</body></html>", "<rss><channel/></rss>", "not xml at all"]) {
      expect(parseSitemapXml(x)).toEqual({ urls: [], children: [] });
    }
  });
});

describe("readSitemaps", () => {
  const D = "https://example.com";

  it("uses robots.txt Sitemap lines (all of them), drops off-domain sitemaps and URLs, keeps www and subdomains", async () => {
    const f = fakeSitemapFetcher({
      [`${D}/pages.xml`]: [200, urlset([[`${D}/a`, "2024-01-01"], ["https://www.example.com/b", "2024-01-02"], ["https://blog.example.com/c", "2024-01-03"], ["https://evil.com/x", "2024-01-01"], ["https://notexample.com/y", "2024-01-01"]])],
      [`${D}/posts.xml`]: [200, urlset([[`${D}/post-1`, "2024-03-01"]])],
    }, { sitemaps: [`${D}/pages.xml`, "https://other.com/sitemap.xml", `${D}/posts.xml`] });
    const r = await readSitemaps(f, "example.com");
    expect(f.got).toEqual([`${D}/pages.xml`, `${D}/posts.xml`]);
    expect(r.sitemaps).toEqual([`${D}/pages.xml`, `${D}/posts.xml`]);
    expect(r.urls.map((u) => u.loc).sort()).toEqual([`${D}/a`, `${D}/post-1`, "https://blog.example.com/c", "https://www.example.com/b"].sort());
    expect(r.problems).toEqual([]);
  });

  it("falls back to /sitemap.xml when robots.txt names none, and stops at the first that works", async () => {
    const f = fakeSitemapFetcher({ [`${D}/sitemap.xml`]: [200, urlset([[`${D}/a`, "2024-01-01"]])], [`${D}/sitemap_index.xml`]: [200, sitemapindex([`${D}/x.xml`])] });
    const r = await readSitemaps(f, "example.com");
    expect(f.got).toEqual([`${D}/sitemap.xml`]);
    expect(r.urls).toHaveLength(1);
    expect(r.problems).toEqual([]);
  });

  it("follows an index one level (and not deeper); a 404 on a guess is not a problem", async () => {
    const f = fakeSitemapFetcher({
      [`${D}/sitemap_index.xml`]: [200, sitemapindex([`${D}/s1.xml`, `${D}/s2.xml`, "https://cdn.other.com/s3.xml"])],
      [`${D}/s1.xml`]: [200, urlset([[`${D}/one`, "2024-01-01"]])],
      [`${D}/s2.xml`]: [200, sitemapindex([`${D}/deeper.xml`])],
      [`${D}/deeper.xml`]: [200, urlset([[`${D}/deep`, "2024-01-01"]])],
    });
    const r = await readSitemaps(f, "example.com");
    expect(f.got).toEqual([`${D}/sitemap.xml`, `${D}/sitemap_index.xml`, `${D}/s1.xml`, `${D}/s2.xml`]);
    expect(r.urls.map((u) => u.loc)).toEqual([`${D}/one`]);
    expect(r.problems).toEqual([]);
  });

  it("when /sitemap.xml is itself an index, follows it and skips the other guess", async () => {
    const f = fakeSitemapFetcher({ [`${D}/sitemap.xml`]: [200, sitemapindex([`${D}/s1.xml`])], [`${D}/s1.xml`]: [200, urlset([[`${D}/one`, "2024-01-01"]])] });
    const r = await readSitemaps(f, "example.com");
    expect(f.got).toEqual([`${D}/sitemap.xml`, `${D}/s1.xml`]);
    expect(r.urls).toHaveLength(1);
  });

  it("notes URLs without lastmod", async () => {
    const f = fakeSitemapFetcher({ [`${D}/sitemap.xml`]: [200, urlset([[`${D}/a`, "2024-01-01"], [`${D}/b`], [`${D}/c`]])] });
    const r = await readSitemaps(f, "example.com");
    expect(r.problems).toEqual(["2 of 3 URLs have no lastmod (the build prompt asks for accurate lastmod)"]);
  });

  it("reports 'no working sitemap' when nothing works", async () => {
    const f = fakeSitemapFetcher({ [`${D}/sitemap.xml`]: [200, "<html>soft 404</html>"] });
    const r = await readSitemaps(f, "example.com");
    expect(r.urls).toEqual([]);
    expect(r.problems).toContain(`${D}/sitemap.xml: no URLs found`);
    expect(r.problems.at(-1)).toMatch(/no working sitemap found/);
    expect(r.problems.some((p) => /HTTP 404/.test(p))).toBe(false);
  });

  it("reports HTTP errors for a configured sitemap and for robots-listed ones", async () => {
    const r1 = await readSitemaps(fakeSitemapFetcher({}), "example.com", `${D}/custom.xml`);
    expect(r1.problems).toEqual([`${D}/custom.xml: HTTP 404`, expect.stringMatching(/no working sitemap/)]);
    const r2 = await readSitemaps(fakeSitemapFetcher({}, { sitemaps: [`${D}/a.xml`, `${D}/b.xml`] }), "example.com");
    expect(r2.problems.slice(0, 2)).toEqual([`${D}/a.xml: HTTP 404`, `${D}/b.xml: HTTP 404`]);
  });

  it("a configured sitemap skips robots.txt discovery", async () => {
    const f = fakeSitemapFetcher({ [`${D}/custom.xml`]: [200, urlset([[`${D}/a`, "2024-01-01"]])] }, { sitemaps: [`${D}/other.xml`] });
    const r = await readSitemaps(f, "example.com", `${D}/custom.xml`);
    expect(f.got).toEqual([`${D}/custom.xml`]);
    expect(r.urls).toHaveLength(1);
  });

  it("a robots.txt failure is noted and the guesses are still tried", async () => {
    const f = fakeSitemapFetcher({ [`${D}/sitemap.xml`]: [200, urlset([[`${D}/a`, "2024-01-01"]])] }, new FetchBlocked("boom"));
    const r = await readSitemaps(f, "example.com");
    expect(r.problems).toEqual(["robots.txt: boom"]);
    expect(r.urls).toHaveLength(1);
  });

  it("accepts the domain as a full origin or with www and still keeps its URLs", async () => {
    for (const dom of ["https://example.com", "https://example.com/", "www.example.com", "EXAMPLE.com"]) {
      const f = fakeSitemapFetcher({ [`${D}/sitemap.xml`]: [200, urlset([[`${D}/a`, "2024-01-01"]])], ["https://www.example.com/sitemap.xml"]: [200, urlset([[`${D}/a`, "2024-01-01"]])] });
      const r = await readSitemaps(f, dom);
      expect(r.urls.map((u) => u.loc), dom).toEqual([`${D}/a`]);
    }
  });

  it("end to end against a local server: robots.txt -> index -> children (one gzipped), off-domain dropped", async () => {
    let s!: TestServer;
    s = await startServer((req, res) => {
      const b = s.base;
      switch (req.url) {
        case "/robots.txt": return res.end(`User-agent: *\nDisallow: /admin\nSitemap: ${b}/sitemap_index.xml\nSitemap: https://elsewhere.com/sitemap.xml`);
        case "/sitemap_index.xml": return res.end(sitemapindex([`${b}/pages.xml`, `${b}/posts.xml.gz`, "https://elsewhere.com/s.xml"]));
        case "/pages.xml": return res.end(urlset([[`${b}/`, "2024-01-01"], [`${b}/services`], ["https://elsewhere.com/page", "2024-01-01"]]));
        case "/posts.xml.gz": res.setHeader("content-type", "application/gzip"); return res.end(gzipSync(urlset([[`${b}/blog/1`, "2024-06-01"]])));
        default: res.statusCode = 404; return res.end();
      }
    });
    try {
      const f = new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 });
      const r = await readSitemaps(f, s.base);
      expect(r.sitemaps).toEqual([`${s.base}/sitemap_index.xml`, `${s.base}/pages.xml`, `${s.base}/posts.xml.gz`]);
      expect(r.urls.map((u) => u.loc)).toEqual([`${s.base}/`, `${s.base}/services`, `${s.base}/blog/1`]);
      expect(r.problems).toEqual(["1 of 3 URLs have no lastmod (the build prompt asks for accurate lastmod)"]);
      expect(s.hits.filter((h) => h.path === "/robots.txt")).toHaveLength(1);
    } finally { await s.close(); }
  });

  it("end to end: falls back to /sitemap.xml on a server whose robots.txt is 404", async () => {
    let s!: TestServer;
    s = await startServer((req, res) => {
      if (req.url === "/sitemap.xml") return res.end(urlset([[`${s.base}/x`, "2024-01-01"]]));
      res.statusCode = 404; res.end();
    });
    try {
      const r = await readSitemaps(new SafeFetcher({ allowPrivateForTests: true, minIntervalMs: 0 }), s.base);
      expect(r.urls).toEqual([{ loc: `${s.base}/x`, lastmod: "2024-01-01" }]);
      expect(r.problems).toEqual([]);
    } finally { await s.close(); }
  });
});

/* ================================================================== Google */
const { privateKey: PRIV, publicKey: PUB } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const KEY = { type: "service_account", client_email: "seo-bot@agency-project.iam.gserviceaccount.com", private_key: PRIV, project_id: "agency-project" };
const b64urlDecode = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** A GoogleClient whose token and API calls both go to a fake fetch; api() answers API calls. */
function googleWith(api: (call: { url: string; body: any; headers: Record<string, string> }, i: number) => Response) {
  let n = 0;
  const f = fakeFetch((c) => c.url === "https://oauth2.example/token" ? json({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }) : api(c, n++));
  const g = new GoogleClient({ key: KEY, fetchImpl: f, tokenUri: "https://oauth2.example/token", apiBase: { webmasters: "https://gsc.example/webmasters/v3", searchconsole: "https://sc.example/v1", analyticsdata: "https://ga.example/v1beta" } });
  return { g, f, apiCalls: () => f.calls.filter((c) => c.url !== "https://oauth2.example/token") };
}

describe("GoogleClient sign-in (JWT bearer)", () => {
  it("posts a valid RS256 JWT with the right claims to the token endpoint and caches the token", async () => {
    let issued = 0;
    const s = await startServer((_q, res) => { issued++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ access_token: `tok-${issued}`, expires_in: 3600, token_type: "Bearer" })); });
    try {
      const tokenUri = s.base + "/token";
      const g = new GoogleClient({ key: KEY, tokenUri });
      expect(g.email).toBe(KEY.client_email);
      const before = Math.floor(Date.now() / 1000);
      expect(await g.accessToken()).toBe("tok-1");
      expect(await g.accessToken()).toBe("tok-1");
      expect(s.hits).toHaveLength(1);

      const hit = s.hits[0];
      expect(hit.path).toBe("/token");
      expect(hit.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      const form = new URLSearchParams(hit.body);
      expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
      const jwt = form.get("assertion")!;
      const [h, c, sig] = jwt.split(".");
      expect(jwt.split(".")).toHaveLength(3);
      expect(jwt).not.toMatch(/[+/=]/); // base64url, no padding
      expect(JSON.parse(b64urlDecode(h).toString())).toEqual({ alg: "RS256", typ: "JWT" });
      const v = createVerify("RSA-SHA256"); v.update(`${h}.${c}`);
      expect(v.verify(PUB, b64urlDecode(sig))).toBe(true);
      const claims = JSON.parse(b64urlDecode(c).toString());
      expect(claims.iss).toBe(KEY.client_email);
      expect(claims.aud).toBe(tokenUri);
      expect(claims.scope).toBe("https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly");
      expect(claims.scope.split(" ").sort()).toEqual([...SCOPES].sort());
      expect(claims.scope).not.toMatch(/(webmasters|analytics)(\s|$)/); // never the write scopes
      expect(claims.iat).toBeGreaterThanOrEqual(before - 1);
      expect(claims.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1);
      expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
      expect(claims.exp).toBeGreaterThan(claims.iat);
    } finally { await s.close(); }
  });

  it("signs in again when the token is near expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-01T12:00:00Z"); vi.setSystemTime(t0);
    let n = 0;
    const f = fakeFetch(() => json({ access_token: `tok-${++n}`, expires_in: 3600 }));
    const g = new GoogleClient({ key: KEY, fetchImpl: f, tokenUri: "https://oauth2.example/token" });
    expect(await g.accessToken()).toBe("tok-1");
    vi.setSystemTime(t0.getTime() + 3000_000); // 50 minutes later: still valid
    expect(await g.accessToken()).toBe("tok-1");
    vi.setSystemTime(t0.getTime() + 3500_000); // inside the last 2 minutes: refresh
    expect(await g.accessToken()).toBe("tok-2");
    expect(f.calls).toHaveLength(2);
  });

  it("uses the key file's token_uri when none is given; a failed sign-in is a GoogleError", async () => {
    const f = fakeFetch(() => json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400));
    const g = new GoogleClient({ key: { ...KEY, token_uri: "https://keyfile.example/token" }, fetchImpl: f });
    const err = await g.accessToken().catch((e) => e);
    expect(err).toBeInstanceOf(GoogleError);
    expect(err.message).toMatch(/Google sign-in failed: Invalid JWT Signature/);
    expect(err.status).toBe(400);
    expect(f.calls[0].url).toBe("https://keyfile.example/token");
    const claims = JSON.parse(b64urlDecode(new URLSearchParams(f.calls[0].body).get("assertion")!.split(".")[1]).toString());
    expect(claims.aud).toBe("https://keyfile.example/token");
  });
});

describe("GoogleClient.post", () => {
  it("sends the bearer token and JSON", async () => {
    const { g, apiCalls } = googleWith(() => json({ ok: 1 }));
    expect(await g.post("https://gsc.example/x", { a: 1 })).toEqual({ ok: 1 });
    expect(apiCalls()[0].headers.authorization).toBe("Bearer tok");
    expect(apiCalls()[0].headers["content-type"]).toBe("application/json");
    expect(apiCalls()[0].body).toEqual({ a: 1 });
  });

  it("retries 429 and 5xx with back-off, then succeeds", async () => {
    vi.useFakeTimers();
    const seq = [json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429), json({}, 503), json({}, 500), json({ done: true })];
    const { g, apiCalls } = googleWith((_c, i) => seq[i]);
    const r = await settle(g.post("https://gsc.example/x", {}));
    expect(r).toEqual({ ok: true, value: { done: true } });
    expect(apiCalls()).toHaveLength(4);
  });

  it("gives up after 3 retries with a retryable GoogleError", async () => {
    vi.useFakeTimers();
    const { g, apiCalls } = googleWith(() => json({ error: { message: "backend down", status: "UNAVAILABLE" } }, 503));
    const r = await settle(g.post("https://gsc.example/x", {}));
    expect(r.ok).toBe(false);
    const e = (r as any).error;
    expect(e).toBeInstanceOf(GoogleError);
    expect(e.status).toBe(503); expect(e.retryable).toBe(true); expect(e.reason).toBe("UNAVAILABLE");
    expect(e.message).toMatch(/backend down/);
    expect(apiCalls()).toHaveLength(4);
  });

  it("403 is not retried and tells the owner to add the service-account email", async () => {
    const { g, apiCalls } = googleWith(() => json({ error: { code: 403, message: "User does not have sufficient permission for site 'sc-domain:example.com'.", status: "PERMISSION_DENIED" } }, 403));
    const e = await g.post("https://gsc.example/x", {}).catch((x) => x);
    expect(e).toBeInstanceOf(GoogleError);
    expect(e.status).toBe(403); expect(e.retryable).toBe(false); expect(e.reason).toBe("PERMISSION_DENIED");
    expect(e.message).toContain(`Add ${KEY.client_email} as a user`);
    expect(apiCalls()).toHaveLength(1);
  });

  it("404 says the property was not found; 400 carries Google's message", async () => {
    expect((await googleWith(() => json({ error: { message: "nope" } }, 404)).g.post("https://gsc.example/x", {}).catch((x) => x)).message).toMatch(/could not find that property/);
    expect((await googleWith(() => json({ error: { message: "bad field" } }, 400)).g.post("https://gsc.example/x", {}).catch((x) => x)).message).toBe("Google API error 400: bad field");
  });
});

describe("gscQuery", () => {
  const row = (k: string) => ({ keys: [k], clicks: 1, impressions: 10, ctr: 0.1, position: 3.2 });

  it("URL-encodes the property, defaults to web + final data, and pages by startRow until 0 rows", async () => {
    const pages = [[row("a"), row("b"), row("c")], [row("d"), row("e")], []];
    const { g, apiCalls } = googleWith((_c, i) => json(pages[i].length ? { rows: pages[i], responseAggregationType: "byPage" } : { responseAggregationType: "byPage" }));
    const rows = await gscQuery(g, "sc-domain:example.com", { startDate: "2026-11-01", endDate: "2026-11-28", dimensions: ["date", "page"] });
    expect(rows.map((r) => r.keys[0])).toEqual(["a", "b", "c", "d", "e"]);
    const calls = apiCalls();
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe("https://gsc.example/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query");
    expect(calls.map((c) => c.body.startRow)).toEqual([0, 3, 5]);
    expect(calls[0].body).toEqual({ type: "web", dataState: "final", startDate: "2026-11-01", endDate: "2026-11-28", dimensions: ["date", "page"], rowLimit: 25000, startRow: 0 });
  });

  it("URL-prefix properties are encoded too; caller options win; rowLimit is capped at 25,000", async () => {
    const { g, apiCalls } = googleWith(() => json({}));
    await gscQuery(g, "https://www.example.com/", { startDate: "2026-11-01", endDate: "2026-11-02", dimensions: ["query"], dataState: "all", type: "image", rowLimit: 100000, startRow: 10 });
    const c = apiCalls()[0];
    expect(c.url).toBe("https://gsc.example/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/searchAnalytics/query");
    expect(c.body).toMatchObject({ type: "image", dataState: "all", rowLimit: 25000, startRow: 10 });
  });
});

describe("inspectUrl / isIndexed", () => {
  it("posts the inspection request and maps indexStatusResult", async () => {
    const isr = { verdict: "PASS", coverageState: "Submitted and indexed", indexingState: "INDEXING_ALLOWED", robotsTxtState: "ALLOWED", pageFetchState: "SUCCESSFUL", lastCrawlTime: "2026-12-01T08:00:00Z", googleCanonical: "https://example.com/a", userCanonical: "https://example.com/a" };
    const { g, apiCalls } = googleWith(() => json({ inspectionResult: { inspectionResultLink: "https://search.google.com/...", indexStatusResult: isr } }));
    const r = await inspectUrl(g, "sc-domain:example.com", "https://example.com/a");
    expect(apiCalls()[0].url).toBe("https://sc.example/v1/urlInspection/index:inspect");
    expect(apiCalls()[0].body).toEqual({ inspectionUrl: "https://example.com/a", siteUrl: "sc-domain:example.com", languageCode: "en-US" });
    expect(r).toMatchObject(isr);
    expect(r.raw.indexStatusResult).toEqual(isr);
    expect(isIndexed(r)).toBe(true);
  });

  it("missing fields are null", async () => {
    const { g } = googleWith(() => json({ inspectionResult: { indexStatusResult: { verdict: "NEUTRAL", coverageState: "URL is unknown to Google" } } }));
    const r = await inspectUrl(g, "sc-domain:example.com", "https://example.com/new");
    expect(r).toMatchObject({ verdict: "NEUTRAL", coverageState: "URL is unknown to Google", indexingState: null, robotsTxtState: null, pageFetchState: null, lastCrawlTime: null, googleCanonical: null, userCanonical: null });
    const empty = await inspectUrl(googleWith(() => json({})).g, "sc-domain:example.com", "https://example.com/x");
    expect(empty.verdict).toBeNull(); expect(empty.raw).toBeNull();
  });

  it("isIndexed looks at verdict only, never the free-text coverageState", () => {
    expect(isIndexed({ verdict: "PASS" })).toBe(true);
    for (const v of ["FAIL", "NEUTRAL", "PARTIAL", "VERDICT_UNSPECIFIED", null]) expect(isIndexed({ verdict: v })).toBe(false);
    expect(isIndexed({ verdict: "NEUTRAL", coverageState: "Submitted and indexed" } as any)).toBe(false);
  });
});

describe("ga4Report", () => {
  it("sends the runReport shape, converts metric strings to numbers and pages by offset", async () => {
    const r1 = { rowCount: 3, rows: [{ dimensionValues: [{ value: "20261201" }, { value: "/a" }], metricValues: [{ value: "12" }, { value: "1.5" }] }, { dimensionValues: [{ value: "20261201" }, { value: "/b" }], metricValues: [{ value: "0" }, { value: "2" }] }] };
    const r2 = { rowCount: 3, rows: [{ dimensionValues: [{ value: "20261202" }, { value: "(not set)" }], metricValues: [{ value: "7" }, {}] }] };
    const { g, apiCalls } = googleWith((_c, i) => json([r1, r2][i]));
    const filter = { filter: { fieldName: "eventName", stringFilter: { value: "generate_lead" } } };
    const rep = await ga4Report(g, "123456789", { startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["date", "landingPage"], metrics: ["sessions", "keyEvents"], dimensionFilter: filter });
    const calls = apiCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://ga.example/v1beta/properties/123456789:runReport");
    expect(calls[0].body).toEqual({
      dateRanges: [{ startDate: "2026-11-01", endDate: "2026-11-30" }],
      dimensions: [{ name: "date" }, { name: "landingPage" }], metrics: [{ name: "sessions" }, { name: "keyEvents" }],
      dimensionFilter: filter, limit: "100000", offset: "0", keepEmptyRows: false,
    });
    expect(calls[1].body.offset).toBe("2");
    expect(rep.dimensions).toEqual(["date", "landingPage"]); expect(rep.metrics).toEqual(["sessions", "keyEvents"]);
    expect(rep.rows).toEqual([{ d: ["20261201", "/a"], m: [12, 1.5] }, { d: ["20261201", "/b"], m: [0, 2] }, { d: ["20261202", "(not set)"], m: [7, 0] }]);
  });

  it("an empty report is one call with no rows", async () => {
    const { g, apiCalls } = googleWith(() => json({ kind: "analyticsData#runReport" }));
    expect((await ga4Report(g, "1", { startDate: "a", endDate: "b", dimensions: [], metrics: ["sessions"] })).rows).toEqual([]);
    expect(apiCalls()).toHaveLength(1);
  });
});

describe("pagespeed", () => {
  const psi = {
    loadingExperience: { overall_category: "AVERAGE", metrics: {
      LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900, category: "AVERAGE" }, INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: "FAST" }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: "FAST" },
    } },
    lighthouseResult: { categories: { performance: { score: 0.873 } }, audits: { "largest-contentful-paint": { score: 0.5, numericValue: 3100 }, "speed-index": { score: 0.9, numericValue: 2000 }, "unused-css": { score: 0 } } },
  };

  it("parses field metrics (CLS = percentile / 100), category and the lab score; key only when given", async () => {
    const f = fakeFetch(() => json(psi));
    const r = await pagespeed("https://example.com/a?b=1", "mobile", "KEY123", f, "https://psi.example/v5");
    expect(r).toMatchObject({ lcpMs: 2900, inpMs: 180, cls: 0.05, fieldCategory: "AVERAGE", perfScore: 87 });
    expect(r.raw.audits).toEqual({ "largest-contentful-paint": { score: 0.5, value: 3100 }, "speed-index": { score: 0.9, value: 2000 } });
    const u = new URL(f.calls[0].url);
    expect(u.origin + u.pathname).toBe("https://psi.example/v5/runPagespeed");
    expect(Object.fromEntries(u.searchParams)).toEqual({ url: "https://example.com/a?b=1", strategy: "mobile", category: "performance", key: "KEY123" });

    const f2 = fakeFetch(() => json(psi));
    await pagespeed("https://example.com/", "desktop", undefined, f2, "https://psi.example/v5");
    expect(new URL(f2.calls[0].url).searchParams.has("key")).toBe(false);
    expect(new URL(f2.calls[0].url).searchParams.get("strategy")).toBe("desktop");
  });

  it("missing field data and missing score give null", async () => {
    const r = await pagespeed("https://example.com/", "mobile", undefined, fakeFetch(() => json({ lighthouseResult: { categories: { performance: { score: null } } } })), "https://psi.example/v5");
    expect(r).toMatchObject({ lcpMs: null, inpMs: null, cls: null, fieldCategory: null, perfScore: null });
    const r2 = await pagespeed("https://example.com/", "mobile", undefined, fakeFetch(() => json({ loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 1200 } } }, lighthouseResult: { categories: { performance: { score: 0 } } } })), "https://psi.example/v5");
    expect(r2).toMatchObject({ lcpMs: 1200, inpMs: null, cls: null, perfScore: 0 });
  });

  it("4xx errors throw; 429 is retried and then explains the missing key", async () => {
    const e = await pagespeed("https://example.com/", "mobile", "k", fakeFetch(() => json({ error: { message: "Invalid URL" } }, 400)), "https://psi.example/v5").catch((x) => x);
    expect(e).toBeInstanceOf(GoogleError); expect(e.message).toBe("PageSpeed error 400: Invalid URL");
    vi.useFakeTimers();
    const f = fakeFetch(() => json({ error: { message: "Quota exceeded" } }, 429));
    const r = await settle(pagespeed("https://example.com/", "mobile", undefined, f, "https://psi.example/v5"));
    expect(r.ok).toBe(false);
    expect((r as any).error.message).toMatch(/add a PageSpeed API key/);
    expect(f.calls).toHaveLength(3);
  });
});

/* ================================================================== DataForSEO */
const dfsOk = (tasks: any[], extra: any = {}) => json({ version: "0.1.20260101", status_code: 20000, status_message: "Ok.", time: "0.1 sec.", cost: tasks.reduce((a, t) => a + (t.cost ?? 0), 0), tasks_count: tasks.length, tasks_error: 0, tasks, ...extra });
const dfsErr = (code: number, message: string, http = 200) => json({ status_code: code, status_message: message, cost: 0, tasks: [] }, http);
const dfs = (h: Parameters<typeof fakeFetch>[0]) => { const f = fakeFetch(h); return { d: new DataForSeo({ login: "agency@example.com", password: "s3cret", base: "https://dfs.example/", fetchImpl: f }), f }; };

describe("DataForSeo client", () => {
  it("sends Basic auth and reads the balance", async () => {
    const { d, f } = dfs(() => dfsOk([{ id: "t", status_code: 20000, result: [{ login: "agency@example.com", money: { balance: 41.25 } }] }]));
    expect(await d.balance()).toEqual({ balance: 41.25, login: "agency@example.com" });
    expect(f.calls[0].url).toBe("https://dfs.example/v3/appendix/user_data");
    expect(f.calls[0].headers.authorization).toBe("Basic " + Buffer.from("agency@example.com:s3cret").toString("base64"));
    expect(f.calls[0].method).toBe("GET");
  });

  it("HTTP 200 with status_code 40100 is a login error and is not retried", async () => {
    const { d, f } = dfs(() => dfsErr(40100, "You are not authorized to access this resource."));
    const e = await d.balance().catch((x) => x);
    expect(e).toBeInstanceOf(DfsError); expect(e.code).toBe(40100); expect(e.retryable).toBe(false);
    expect(e.message).toMatch(/refused the login/);
    expect(f.calls).toHaveLength(1);
    const e2 = await dfs(() => new Response("Unauthorized", { status: 401 })).d.balance().catch((x) => x);
    expect(e2.message).toMatch(/refused the login/);
  });

  it.each([[40200, "Payment Required."], [40210, "Insufficient funds."]])("status_code %s is a balance message", async (code, msg) => {
    const { d, f } = dfs(() => dfsErr(code, msg));
    const e = await d.balance().catch((x) => x);
    expect(e.code).toBe(code); expect(e.message).toMatch(/balance is too low/); expect(f.calls).toHaveLength(1);
  });

  it("status_code 50000 is retried, then succeeds", async () => {
    vi.useFakeTimers();
    const seq = [dfsErr(50000, "Internal Error."), dfsErr(50000, "Internal Error."), dfsOk([{ status_code: 20000, result: [{ money: { balance: 1 } }] }])];
    const { d, f } = dfs((_c, i) => seq[i]);
    const r = await settle(d.balance());
    expect(r).toEqual({ ok: true, value: { balance: 1, login: "" } });
    expect(f.calls).toHaveLength(3);
  });

  it("status_code 50000 every time gives up after 3 retries", async () => {
    vi.useFakeTimers();
    const { d, f } = dfs(() => dfsErr(50000, "Internal Error."));
    const r = await settle(d.balance());
    expect(r.ok).toBe(false);
    expect((r as any).error).toBeInstanceOf(DfsError); expect((r as any).error.retryable).toBe(true);
    expect(f.calls).toHaveLength(4);
  });

  it("other errors carry the code and message", async () => {
    const e = await dfs(() => dfsErr(40501, "Invalid Field: 'depth'.")).d.balance().catch((x) => x);
    expect(e.message).toBe("DataForSEO error 40501: Invalid Field: 'depth'."); expect(e.retryable).toBe(false);
  });
});

describe("DataForSeo SERP tasks", () => {
  it("postSerpTasks: default depth 100, passes options through, maps 20100 as ok with per-task cost", async () => {
    const { d, f } = dfs((c) => dfsOk([
      { id: "11111111-0000-0000-0000-000000000001", status_code: 20100, status_message: "Task Created.", cost: 0.0012, data: { keyword: "adu builder la", tag: "kw:1" } },
      { id: "11111111-0000-0000-0000-000000000002", status_code: 40501, status_message: "Invalid Field: 'location_code'.", cost: 0, data: { keyword: "bad" } },
      { id: "11111111-0000-0000-0000-000000000003", status_code: 20100, status_message: "Task Created.", cost: 0.0006, data: { keyword: c.body[2].keyword } },
    ]));
    const out = await d.postSerpTasks([
      { keyword: "adu builder la", location_code: 1013962, language_code: "en", device: "mobile", tag: "kw:1", load_async_ai_overview: true },
      { keyword: "bad", location_code: 0, language_code: "en", device: "desktop" },
      { keyword: "kitchen remodel glendale", location_code: 1013962, language_code: "en", device: "desktop", depth: 10, tag: "kw:3" },
    ]);
    expect(f.calls[0].url).toBe("https://dfs.example/v3/serp/google/organic/task_post");
    expect(f.calls[0].method).toBe("POST");
    expect(f.calls[0].body).toEqual([
      { depth: 100, keyword: "adu builder la", location_code: 1013962, language_code: "en", device: "mobile", tag: "kw:1", load_async_ai_overview: true },
      { depth: 100, keyword: "bad", location_code: 0, language_code: "en", device: "desktop" },
      { depth: 10, keyword: "kitchen remodel glendale", location_code: 1013962, language_code: "en", device: "desktop", tag: "kw:3" },
    ]);
    expect(out).toEqual([
      { id: "11111111-0000-0000-0000-000000000001", tag: "kw:1", keyword: "adu builder la", cost: 0.0012, ok: true, message: "Task Created." },
      { id: "11111111-0000-0000-0000-000000000002", tag: null, keyword: "bad", cost: 0, ok: false, message: "Invalid Field: 'location_code'." },
      { id: "11111111-0000-0000-0000-000000000003", tag: "kw:3", keyword: "kitchen remodel glendale", cost: 0.0006, ok: true, message: "Task Created." },
    ]);
  });

  it("postSerpTasks: refuses more than 100 tasks and sends nothing for none", async () => {
    const { d, f } = dfs(() => dfsOk([]));
    const t = { keyword: "k", location_code: 2840, language_code: "en", device: "desktop" };
    await expect(d.postSerpTasks(Array(101).fill(t))).rejects.toThrow(/at most 100/);
    expect(await d.postSerpTasks([])).toEqual([]);
    expect(f.calls).toHaveLength(0);
  });

  it("tasksReady flattens the result ids", async () => {
    const { d, f } = dfs(() => dfsOk([{ id: "x", status_code: 20000, result: [{ id: "a", se: "google" }, { id: "b" }] }, { id: "y", status_code: 20000, result: null }, { id: "z", status_code: 20000, result: [{ id: "c" }] }]));
    expect(await d.tasksReady()).toEqual(["a", "b", "c"]);
    expect(f.calls[0].url).toBe("https://dfs.example/v3/serp/google/organic/tasks_ready");
  });

  it.each([40601, 40602])("serpResult: task status %s (not ready) gives null", async (code) => {
    const { d } = dfs(() => dfsOk([{ id: "t1", status_code: code, status_message: code === 40601 ? "Task Handed." : "Task In Queue.", result: null }]));
    expect(await d.serpResult("t1")).toBeNull();
  });

  it.each([40601, 40602])("serpResult: top-level status %s also gives null", async (code) => {
    const { d } = dfs(() => dfsErr(code, "Task In Queue."));
    expect(await d.serpResult("t1")).toBeNull();
  });

  it("serpResult: returns items, item_types and check_url; other task errors throw", async () => {
    const items = [{ type: "organic", rank_group: 1, rank_absolute: 2, domain: "example.com", url: "https://example.com/" }];
    const { d, f } = dfs(() => dfsOk([{ id: "t/1", status_code: 20000, result: [{ keyword: "k", check_url: "https://www.google.com/search?q=k", item_types: ["organic", "ai_overview"], items }] }]));
    expect(await d.serpResult("t/1")).toEqual({ items, itemTypes: ["organic", "ai_overview"], checkUrl: "https://www.google.com/search?q=k" });
    expect(f.calls[0].url).toBe("https://dfs.example/v3/serp/google/organic/task_get/advanced/t%2F1");
    const { d: d2 } = dfs(() => dfsOk([{ id: "t", status_code: 20000, result: [{ items: null, item_types: null }] }]));
    expect(await d2.serpResult("t")).toEqual({ items: [], itemTypes: [], checkUrl: null });
    const { d: d3 } = dfs(() => dfsOk([{ id: "t", status_code: 40400, status_message: "Not Found." }]));
    await expect(d3.serpResult("t")).rejects.toThrow(/Not Found/);
  });
});

describe("readSerp", () => {
  const items: SerpItem[] = [
    { type: "ai_overview" },
    { type: "local_pack", rank_group: 1, rank_absolute: 2, domain: "competitor-adu.com", title: "Competitor ADU" },
    { type: "local_pack", rank_group: 2, rank_absolute: 3, domain: "www.example.com", title: "Example Builders" },
    { type: "organic", rank_group: 3, rank_absolute: 7, domain: "blog.example.com", url: "https://blog.example.com/adu-cost" },
    { type: "organic", rank_group: 1, rank_absolute: 4, domain: "yelp.com", url: "https://www.yelp.com/search" },
    { type: "organic", rank_group: 2, rank_absolute: 5, domain: "www.example.com", url: "https://www.example.com/adu" },
    { type: "organic", rank_group: 4, rank_absolute: 8, domain: "notexample.com", url: "https://notexample.com/" },
    { type: "people_also_ask", rank_group: 1, rank_absolute: 6 },
  ];

  it("best organic rank for the domain (www and subdomains count), local pack, AI Overview, top 10", () => {
    const r = readSerp(items, "example.com", ["ai_overview", "local_pack", "organic", "people_also_ask"]);
    expect(r).toMatchObject({ rankGroup: 2, rankAbsolute: 5, url: "https://www.example.com/adu", localPack: true, inLocalPack: true, aiOverview: true });
    expect(r.top).toEqual([
      { rank: 1, domain: "yelp.com", url: "https://www.yelp.com/search" },
      { rank: 2, domain: "www.example.com", url: "https://www.example.com/adu" },
      { rank: 3, domain: "blog.example.com", url: "https://blog.example.com/adu-cost" },
      { rank: 4, domain: "notexample.com", url: "https://notexample.com/" },
    ]);
    expect(readSerp(items, "www.EXAMPLE.com").rankGroup).toBe(2);
  });

  it("other domains, and look-alike domains, do not count", () => {
    const r = readSerp(items, "example.org");
    expect(r).toMatchObject({ rankGroup: null, rankAbsolute: null, url: null, localPack: true, inLocalPack: false });
    expect(readSerp(items.filter((i) => i.domain !== "www.example.com" && i.domain !== "blog.example.com"), "example.com").rankGroup).toBeNull();
    expect(readSerp(items, "ample.com").rankGroup).toBeNull();
  });

  it("AI Overview from item_types alone; no local pack when there is none", () => {
    const organicOnly = items.filter((i) => i.type === "organic");
    expect(readSerp(organicOnly, "example.com", ["organic", "ai_overview"]).aiOverview).toBe(true);
    expect(readSerp(organicOnly, "example.com", ["organic"]).aiOverview).toBe(false);
    expect(readSerp(organicOnly, "example.com")).toMatchObject({ localPack: false, inLocalPack: false });
  });

  it("a map block counts as a local pack; nested pack items are checked too", () => {
    expect(readSerp([{ type: "map", rank_group: 1, rank_absolute: 1 }], "example.com").localPack).toBe(true);
    expect(readSerp([{ type: "local_pack", items: [{ domain: "example.com" }] }], "example.com").inLocalPack).toBe(true);
  });

  it("only the first ten organic results go in top", () => {
    const many: SerpItem[] = Array.from({ length: 15 }, (_, i) => ({ type: "organic", rank_group: 15 - i, rank_absolute: 15 - i, domain: `site${15 - i}.com`, url: `https://site${15 - i}.com/` }));
    const r = readSerp(many, "site12.com");
    expect(r.top).toHaveLength(10);
    expect(r.top.map((t) => t.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(r.rankGroup).toBe(12);
  });
});
