/** Small fakes for the data connector unit tests (no Postgres, no Redis, no outside network). */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SafeFetcher, FetchResult, RobotsRules } from "../../src/data/fetcher.js";

export interface Hit { path: string; host: string; headers: IncomingMessage["headers"]; at: number; body: string }
export interface TestServer { base: string; port: number; hits: Hit[]; close(): Promise<void> }

/** A local HTTP server on 127.0.0.1 with a random port; every request is logged in hits. */
export async function startServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => unknown): Promise<TestServer> {
  const hits: Hit[] = [];
  const srv: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      hits.push({ path: req.url ?? "", host: String(req.headers.host ?? ""), headers: req.headers, at: Date.now(), body });
      try { await handler(req, res, body); } catch (e: any) { res.statusCode = 500; res.end(String(e?.message ?? e)); }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`, port, hits,
    close: () => new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

export const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export interface FetchCall { url: string; method: string; headers: Record<string, string>; body: any }
/** A fetch stand-in: the handler sees each call (body JSON-parsed when it can be). */
export function fakeFetch(handler: (call: FetchCall, index: number) => Response | Promise<Response>): typeof fetch & { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const f = (async (input: any, init: any = {}) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    let body: any = init.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* form or text */ } }
    const call: FetchCall = { url: String(input), method: init.method ?? "GET", headers, body };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as any;
  f.calls = calls;
  return f;
}

/** A SafeFetcher stand-in for readSitemaps: robots rules plus a map of URL -> [status, body]. */
export function fakeSitemapFetcher(pages: Record<string, [number, string]>, robots: Partial<RobotsRules> | Error = {}): SafeFetcher & { got: string[] } {
  const got: string[] = [];
  const f = {
    got,
    async robotsFor(_u: URL): Promise<RobotsRules> {
      if (robots instanceof Error) throw robots;
      return { groups: [], sitemaps: [], ...robots };
    },
    async get(url: string): Promise<FetchResult> {
      got.push(url);
      const p = pages[url];
      if (p instanceof Error) throw p;
      const [status, text] = p ?? [404, "not found"];
      const body = Buffer.from(text);
      return { url, status, contentType: "application/xml", body, text: () => text };
    },
  };
  return f as any;
}

export const urlset = (urls: Array<[string, string?]>) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
  urls.map(([loc, lastmod]) => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`).join("") + `</urlset>`;

export const sitemapindex = (locs: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
  locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("") + `</sitemapindex>`;
