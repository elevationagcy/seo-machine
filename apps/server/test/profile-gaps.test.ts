/**
 * "Facts to add to the profile" (docs/SCORING-V3.md section 9; src/profile-gaps.ts).
 *
 * Pure tests: normalising, extraction (kernel placeholder detection, kept-version missing facts
 * only, malformed assets), the grouping rule on cases taken from the real legacy placeholders
 * (must merge / must not merge), ordering and caps, and the report on the real legacy data
 * checked against an independent count. Route tests on real Postgres 16: the Data page panel
 * and the JSON for owner, editor and viewer, client isolation through row-level security, and
 * HTML escaping.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { importLegacy, readExport } from "../src/import-legacy.js";
import {
  buildProfileGaps, extractAsks, groupAsks, keptMissingFacts, normaliseAsk, profileGaps, profileOptions, sameFact,
  MAX_EXAMPLES, MAX_GROUPS, MAX_GROUP_ASSETS, MAX_TEXT, type Ask, type AssetRow, type GroupOptions,
} from "../src/profile-gaps.js";
import { FACTS_SHOWN } from "../src/routes/data.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, TEST_MASTER_KEY, testMk } from "./helpers/auth.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const LEGACY = join(resolve(HERE, "..", "..", ".."), "legacy", "data");

/* ------------------------------------------------------------------ the real data */

const exp = readExport(LEGACY); // checks MANIFEST.json checksums
const legacyAssets = exp.docs.assets;
const legacyClient = exp.docs.clients[0];
const legacyOpts: GroupOptions = profileOptions(legacyClient.data.name, legacyClient.data);
const rowOf = (d: { id: string; data: any }): AssetRow => ({ id: d.id, keyword: d.data.keyword, status: d.data.status, final: d.data.final, history: d.data.history, bestRound: d.data.bestRound });
const legacyRows = legacyAssets.map(rowOf);
/** Every ask the legacy data holds (placeholders and kept-version missing facts): the corpus for the rule. */
const corpus = legacyRows.flatMap((r) => extractAsks(r).asks.map((a) => a.text));
const same = (a: string, b: string) => sameFact(a, b, { ...legacyOpts, corpus });

/** Independent count: every string in `final`, a plain regex, distinct per asset. */
function independentPlaceholders(final: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (x: unknown) => {
    if (typeof x === "string") for (const m of x.match(/\[ADD:[^\]\n]*\]/g) ?? []) out.add(m.trim());
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  walk(final);
  return out;
}

const asset = (id: string, extra: Partial<{ keyword: string; status: string }> = {}) => ({ id, keyword: extra.keyword ?? id, status: extra.status ?? "needs facts" });
const ask = (text: string, assetId: string, source: Ask["source"] = "placeholder"): Ask => ({ text, source, asset: asset(assetId) });

/* ------------------------------------------------------------------ pure */

describe("normaliseAsk", () => {
  it.each([
    ["[ADD: Stepan's surname]", "stepan's surname"],
    ["[ADD: the exact Google review link.]", "google review link"],
    ["  [ADD:   a  real   photo ]  ", "photo"],
    ["The client's specific business phone number;", "business phone number"],
    ["[ADD: your current Google rating and review count]", "google rating and review count"],
    ["Your Authorized Rep channel", "authorized rep channel"],
    ["[ADD:]", ""],
    ["[ADD: ...]", ""],
    ["Typical time from first call to live ads", "typical time from first call to live ads"],
    ["“Stepan’s  surname”", "stepan's surname"],
  ])("%s -> %s", (raw, want) => expect(normaliseAsk(raw)).toBe(want));

  it("is total: never throws, bounded output", () => {
    for (const v of [null, undefined, 42, {}, [], "x".repeat(10_000)]) expect(normaliseAsk(v as any).length).toBeLessThanOrEqual(300);
  });
});

describe("extraction", () => {
  it("finds placeholders in every text field of the kept content, distinct per asset, with context", () => {
    const r = extractAsks({
      id: "a1", keyword: "kw", status: "needs facts",
      final: {
        titleTag: "Title [ADD: city]", metaDescription: "Call [ADD: business phone number] today.",
        markdown: "# H\n\nCall [ADD: business phone number].\n\nWe serve [ADD: city].\n\n## FAQ\n\n**Q?** [ADD: minimum budget]",
        schema: [{ "@type": "LocalBusiness", telephone: "[ADD: business phone number]", openingHours: "[ADD: opening hours]" }],
        faq: [{ q: "How long?", a: "[ADD: typical time from first call to live ads]" }],
        images: [{ altText: "x", description: "[ADD: real team photo]" }],
      },
      history: [], bestRound: 0,
    });
    expect(r.placeholders).toBe(6);
    expect(r.asks.map((a) => a.text).sort()).toEqual(["[ADD: business phone number]", "[ADD: city]", "[ADD: minimum budget]", "[ADD: opening hours]", "[ADD: real team photo]", "[ADD: typical time from first call to live ads]"]);
    expect(r.asks.find((a) => a.text === "[ADD: minimum budget]")!.context).toContain("Q?");
  });

  it("takes missingFacts from the kept version only (history[bestRound]); the last round when bestRound is absent", () => {
    const history = [{ missingFacts: ["draft-only fact"] }, { missingFacts: ["kept fact", "", 7, "second kept fact"] }, { missingFacts: ["later round"] }];
    expect(keptMissingFacts(history, 1)).toEqual(["kept fact", "second kept fact"]);
    expect(keptMissingFacts(history, undefined)).toEqual(["later round"]);
    expect(keptMissingFacts([["as arrays"], null], 0)).toEqual(["as arrays"]); // the shape the query sends
    for (const bad of [5, -1, 1.5, "1", {}]) expect(keptMissingFacts(history, bad)).toEqual([]);
    expect(keptMissingFacts("nope", 0)).toEqual([]);
    expect(keptMissingFacts([{ missingFacts: "not a list" }], 0)).toEqual([]);
  });

  it("malformed assets never throw", () => {
    const deep: any = {}; let cur = deep; for (let i = 0; i < 200; i++) { cur.x = { y: "[ADD: deep]" }; cur = cur.x; }
    const rows: any[] = [
      null, undefined, 42, "string", [], {}, { id: 1 }, { id: "x", final: null }, { id: "x", final: "[ADD: final is a string]" },
      { id: "x", final: [1, 2, null, { a: ["[ADD: nested]"] }] }, { id: "x", final: deep }, { id: "x", final: { markdown: 12 }, history: { 0: 1 }, bestRound: "a" },
      { id: "x", final: { markdown: "[ADD: unclosed" }, history: [null, 3, "s"], bestRound: 1 },
      { id: "x", final: { markdown: "[ADD: " + "z".repeat(50_000) + "]" } },
    ];
    let r: ReturnType<typeof buildProfileGaps> | null = null;
    expect(() => { r = buildProfileGaps(rows); }).not.toThrow();
    expect(r!.scanned).toBe(rows.length);
    for (const g of r!.groups) { expect(g.ask.length).toBeLessThanOrEqual(MAX_TEXT); for (const e of g.examples) expect(e.length).toBeLessThanOrEqual(MAX_TEXT); }
    expect(buildProfileGaps(null as any).groups).toEqual([]);
  });
});

describe("grouping rule (cases from the real legacy placeholders and missing facts)", () => {
  it.each([
    // the owner's surname
    ["[ADD: Stepan's surname]", "Founder's full name"],
    ["Stepan's surname, if public", "Stepan's full name"],
    ["[ADD: Stepan's surname, if it should be public]", "Stepan's surname for Person schema and author credibility"],
    ["Stepan's last name", "Founder Stepan's surname"],
    // a phone number, however it is qualified
    ["[ADD: business phone number]", "Public phone number for NAP and schema"],
    ["[ADD: local phone number, identical on GBP, site footer and every directory]", "Phone number matching the Google Business Profile"],
    ["[ADD: phone number matching Google Business Profile]", "Local phone number for NAP"],
    // time from first call to live campaigns, asked several ways
    ["[ADD: typical time from first call to live ads]", "[ADD: typical onboarding timeline]"],
    ["Typical time from kickoff to live campaigns", "[ADD: usual time from first call to first campaigns live]"],
    ["[ADD: typical launch timeline]", "Typical timeline from first call to live Meta ads"],
    // the period of a figure
    ["As-of date for the 7.4x trailing-12-month ROAS", "[ADD: as-of date for the 7.4x figure]"],
    ["[ADD: Athinas reporting period]", "Athinas Cake Studio reporting period"],
    ["Period for Aram Grigorian testimonial result", "Period for Aram Grigorian's $40K from $1.5K figure"],
    ["Period covered by the $4M+ client revenue figure", "Date or period basis for the $4M+ client revenue figure"],
    // places and profiles
    ["[ADD: opening hours]", "Business hours"],
    ["[ADD: GBP primary and secondary categories]", "Primary and secondary Google Business Profile categories"],
    ["Whether 417 Arden Ave is a staffed office open to visitors or the business is service-area only", "[ADD: whether 417 Arden Ave is a staffed office open to visitors or the business is service-area only (if service-area only, hide the address on GBP)]"],
    ["[ADD: Valley cities served, e.g. Burbank, Van Nuys or Sherman Oaks]", "[ADD: confirmed Valley cities served]"],
    ["Platforms delivered for (Reels, Shorts, TikTok)", "[ADD: platforms delivered for, such as Instagram Reels, YouTube Shorts or TikTok]"],
    ["[ADD: typical time from shoot day to first finished edits]", "Turnaround from shoot day to first edits"],
    ["Who the client's day-to-day contact is", "[ADD: who the client's regular contact is]"],
    ["Whether GBP work is sold standalone or only within SEO", "[ADD: confirm whether GBP work is sold on its own or only as part of SEO]"],
  ])("merges %s  ~  %s", (a, b) => expect(same(a, b)).toBe(true));

  it.each([
    // different figures or clients
    ["As-of date for the 7.4x trailing-12-month ROAS", "Athinas Cake Studio reporting period"],
    ["[ADD: as-of date for the 7.4x figure]", "Period covered by the $4M+ client revenue figure"],
    ["Period for Aram Grigorian testimonial result", "[ADD: Athinas reporting period]"],
    // a vague ask never joins a specific one
    ["[ADD: period this figure covers]", "[ADD: as-of date for the 7.4x figure]"],
    ["[ADD: period the testimonial covers]", "Period for Aram Grigorian testimonial result"],
    ["[ADD: month 2026]", "Month the ChatGPT result for Crescendo was checked"],
    // different facts about the same thing
    ["Period for Aram Grigorian's $40K from $1.5K figure", "Channel behind Aram Grigorian's $40K from $1.5K testimonial"],
    ["[ADD: business phone number]", "[ADD: opening hours]"],
    ["Public phone number", "Confirmation that 417 Arden Ave is a staffed office eligible for a Business Profile"],
    ["[ADD: opening hours]", "[ADD: hours per week or month]"],
    ["Stepan's surname", "Founder time commitment once campaigns are live"],
    ["[ADD: typical time from first call to live ads]", "Turnaround from shoot day to first edits"],
    ["[ADD: typical time from first call to live ads]", "[ADD: typical setup timeline]"],
    ["Whether Meta-only engagements are offered", "[ADD: whether video-only engagements are offered]"],
    ["[ADD: retainer range or starting price]", "Production day price or starting range"],
    ["[ADD: pricing model or starting monthly fee]", "Pricing model or starting price for GBP work"],
    ["[ADD: Google Ads result for an ADU builder or remodeler client, with period]", "[ADD: Meta results for a home service or ADU/remodeler client]"],
    ["A Google Ads result for an ADU builder or remodeler client, with period", "Named local or home service client results (for example an ADU builder or remodeler) with period"],
    ["Confirmation of the ADU builder and remodeler niche for public use", "A real ADU builder or remodeler client situation the client will allow to be described"],
    ["[ADD: Google Business Profile URL]", "[ADD: business phone number]"],
    ["[ADD: minimum monthly ad budget]", "[ADD: management fee structure]"],
    ["[ADD: period this figure covers]", "[ADD: confirm which of these figures cover Meta only versus all channels]"],
  ])("keeps apart %s  |  %s", (a, b) => expect(same(a, b)).toBe(false));

  it("works without a corpus or profile too", () => {
    expect(sameFact("[ADD: Stepan's surname]", "Stepan's last name")).toBe(true);
    expect(sameFact("[ADD: business phone number]", "local phone number for NAP")).toBe(true);
    expect(sameFact("[ADD: period for the 7.4x ROAS]", "[ADD: period for the Athinas figures]")).toBe(false);
    expect(sameFact("[ADD: phone number]", "[ADD: address]")).toBe(false);
    expect(sameFact("[ADD: founder's full name]", "Stepan's surname", { founders: ["Stepan (Founder & CEO)"] })).toBe(true);
  });

  it("complete linkage: a chain A~B, B~C does not put A with C", () => {
    // B (budget and fee) is like A (budget) and like C (fee), but A and C are different facts
    const a = "Minimum monthly ad budget", b = "Minimum monthly ad budget and management fee", c = "Management fee structure";
    const groups = groupAsks([ask(b, "1"), ask(b, "2"), ask(a, "3"), ask(c, "4")], legacyOpts);
    const withA = groups.find((g) => g.examples.includes(a))!, withC = groups.find((g) => g.examples.includes(c))!;
    expect(withA).not.toBe(withC);
  });

  it("orders by distinct pages, then times asked, then wording; counts sources and distinct assets", () => {
    const groups = groupAsks([
      ask("[ADD: opening hours]", "p1"), ask("Business hours", "p1", "reviewer"), ask("[ADD: opening hours]", "p1"),
      ask("[ADD: business phone number]", "p1"), ask("Public phone number", "p2", "reviewer"), ask("Business phone number", "p2", "reviewer"),
      ask("[ADD: Stepan's surname]", "p3"), ask("Stepan's surname", "p3", "reviewer"), ask("[ADD: Stepan's surname]", "p4"),
      ask("[ADD: date checked]", "p5"),
    ], legacyOpts);
    expect(groups.map((g) => [g.ask, g.assetCount, g.count])).toEqual([
      ["Business phone number", 2, 3], ["Stepan's surname", 2, 3], ["Opening hours", 1, 3], ["Date checked", 1, 1],
    ]);
    const hours = groups[2];
    expect(groups[0].examples).toEqual(["Business phone number", "Public phone number"]);
    expect(hours.sources).toEqual({ placeholder: 2, reviewer: 1 });
    expect(hours.assets).toEqual([asset("p1")]);
    expect(hours.examples).toEqual(["Opening hours", "Business hours"]);
  });

  it("caps groups, examples, asset lists and string lengths", () => {
    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa", "quebec"];
    const asks: Ask[] = [];
    for (let i = 0; i < 250; i++) asks.push(ask(`[ADD: ${words[i % 17]} ${words[Math.floor(i / 17) % 17]} ${i}x measure]`, `a${i}`));
    for (let i = 0; i < 150; i++) asks.push(ask("[ADD: business phone number" + " ".repeat(i % 3) + "]", `p${i}`));
    for (const w of ["Local phone number", "Public phone number", "Business phone number for NAP", "Phone number matching the GBP", "Public phone number for schema"]) asks.push(ask(w, "p0", "reviewer"));
    asks.push(ask("[ADD: " + "very long ask ".repeat(100) + "]", "long"));
    const rows: AssetRow[] = asks.map((a, i) => ({ id: a.asset.id + "-" + i, final: { markdown: a.text } }));
    const r = buildProfileGaps(rows);
    expect(r.groups.length).toBe(MAX_GROUPS);
    expect(r.totalGroups).toBeGreaterThan(MAX_GROUPS);
    expect(r.truncated).toBe(true);
    const phone = groupAsks(asks).find((g) => g.ask === "Business phone number")!;
    expect(phone.assetCount).toBe(150);
    expect(phone.assets.length).toBe(MAX_GROUP_ASSETS);
    expect(phone.examples.length).toBe(MAX_EXAMPLES);
    for (const g of groupAsks(asks)) { expect(g.ask.length).toBeLessThanOrEqual(MAX_TEXT); expect(g.examples.every((e) => e.length <= MAX_TEXT)).toBe(true); }
  });

  it("is deterministic and does not depend on input order", () => {
    const asks = legacyRows.flatMap((r) => extractAsks(r).asks);
    const a = groupAsks(asks, legacyOpts);
    expect(groupAsks(asks, legacyOpts)).toEqual(a);
    expect(groupAsks(asks.slice().reverse(), legacyOpts)).toEqual(a);
  });
});

describe("the report on the real legacy data", () => {
  const r = buildProfileGaps(legacyRows, legacyOpts);

  it("totals match an independent count", () => {
    let placeholders = 0, pages = 0, stored = 0, reviewer = 0;
    for (const d of legacyAssets) {
      const n = independentPlaceholders(d.data.final).size;
      placeholders += n; if (n) pages++;
      stored += d.data.placeholders.length;
      reviewer += (d.data.history[d.data.bestRound]?.missingFacts ?? []).length;
    }
    expect(placeholders).toBe(135);                 // the figure in docs/SCORING-V3.md section 9
    expect(stored).toBe(135);                       // the stored arrays agree with the current content
    expect(r.placeholders).toBe(placeholders);
    expect(r.assets).toBe(pages);
    expect(r.scanned).toBe(12);
    expect(r.reviewerFacts).toBe(reviewer);
    // every ask lands in exactly one group
    const sum = r.groups.reduce((s, g) => s + g.count, 0);
    expect(r.truncated).toBe(false);
    expect(sum).toBe(placeholders + reviewer);
    expect(r.groups.reduce((s, g) => s + g.sources.placeholder, 0)).toBe(placeholders);
    for (const g of r.groups) expect(g.assetCount).toBe(new Set(g.assets.map((a) => a.id)).size);
  });

  it("puts the known repeated asks at the top", () => {
    const top = r.groups.slice(0, 3).map((g) => g.ask);
    expect(top).toEqual(["Business phone number", "Stepan's surname", "Typical time from kickoff to live campaigns"]);
    expect(r.groups[0].assetCount).toBeGreaterThanOrEqual(9);
    expect(r.groups[1].assetCount).toBeGreaterThanOrEqual(9);
    expect(r.groups[2].assetCount).toBeGreaterThanOrEqual(8);
    const top15 = r.groups.slice(0, 15);
    const has = (re: RegExp) => top15.find((g) => g.examples.some((e) => re.test(e)) || re.test(g.ask));
    expect(has(/7\.4x/)).toBeTruthy();
    expect(has(/Athinas/)).toBeTruthy();
    expect(has(/Aram Grigorian/)).toBeTruthy();
    expect(has(/management fee/i)).toBeTruthy();
    expect(has(/Google Business Profile URL/)).toBeTruthy();
    // never a group that mixes two different figures
    for (const g of r.groups) {
      const text = [g.ask, ...g.examples].join(" | ");
      expect(/7\.4x/.test(text) && /Athinas|\$4M|Aram/.test(text)).toBe(false);
    }
  });
});

/* ------------------------------------------------------------------ routes and database */

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let cfg: Config; let redis: Redis;

describe("Data page and JSON (Postgres, row-level security)", () => {
  beforeAll(async () => {
    svc = await startServices();
    cfg = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "mock", OPENROUTER_API_KEY: "", MASTER_KEY: TEST_MASTER_KEY });
    redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 });
  }, 60_000);
  afterAll(async () => { await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); await svc?.stop(); });
  beforeEach(async () => {
    await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
    await svc.resetDb(); await redis.flushall();
    await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
    admin = createDb(svc.databaseUrl, 4).pool;
    appRaw = createDb(svc.appUrl, 8).pool;
  });

  const putClient = (id: string, name: string, data: any = {}) => admin.query("INSERT INTO clients (id, name, data) VALUES ($1, $2, $3)", [id, name, { id, name, ...data }]);
  const putAsset = (id: string, clientId: string, keyword: string, data: any) => admin.query(
    "INSERT INTO assets (id, client_id, keyword, asset_type, status, data) VALUES ($1, $2, $3, 'landing', $4, $5)",
    [id, clientId, keyword, data.status ?? "needs facts", { id, clientId, keyword, assetType: "landing", ...data }]);

  async function seed() {
    await putClient("alpha", "Alpha Co", { website: "https://alpha.example", founders: ["Ana (Founder)"] });
    await putClient("beta", "Beta Co", { website: "https://beta.example" });
    await putAsset("alpha-1", "alpha", "alpha plumbing glendale", {
      final: { titleTag: "Alpha", markdown: "Call [ADD: business phone number]. Ana [ADD: Ana's surname] runs it.\n\n[ADD: <script>alert(1)</script> & \"quote\"]" },
      history: [{ missingFacts: ["Abandoned draft fact"] }, { missingFacts: ["Business phone number", "Founder's full name"] }], bestRound: 1,
    });
    await putAsset("alpha-2", "alpha", "alpha drain cleaning", { final: { markdown: "Call [ADD: local phone number for NAP]." }, history: [{ missingFacts: [] }], bestRound: 0 });
    await putAsset("beta-1", "beta", "beta secret keyword", { final: { markdown: "[ADD: beta-only fact about pricing]" }, history: [], bestRound: 0 });
  }
  const appFor = async () => buildApp({ cfg, pool: appRaw, redis, webDist: null, mk: testMk() });

  it("profileGaps reads through the scoped pool: another client's rows are invisible", async () => {
    await seed();
    const own = await profileGaps(scoped(appRaw, ["alpha"]), "alpha");
    expect(own.groups.map((g) => g.ask)).toContain("Business phone number");
    expect(own.placeholders).toBe(4);
    expect(own.assets).toBe(2);
    expect(own.reviewerFacts).toBe(2);
    const phone = own.groups.find((g) => g.ask === "Business phone number")!;
    expect(phone.assetCount).toBe(2);
    expect(phone.count).toBe(3);
    expect(own.groups.some((g) => g.examples.includes("Abandoned draft fact"))).toBe(false); // kept version only
    expect(own.groups.find((g) => g.examples.includes("Founder's full name"))!.examples).toContain("Ana's surname"); // founder name from the profile
    const blind = await profileGaps(scoped(appRaw, ["beta"]), "alpha");
    expect(blind).toMatchObject({ assets: 0, placeholders: 0, scanned: 0, groups: [] });
  });

  it("owner sees the panel and the JSON; HTML is escaped", async () => {
    await seed();
    const app = await appFor();
    const owner = await makeUser(appRaw, "owner");
    const o = as(app, owner.token);
    let r = await o.inject({ method: "GET", url: "/data?client=alpha" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("Facts to add to the profile");
    expect(r.body).toContain("These are facts the writer needed and could not find. Add each one to the client profile once, and future pages will stop asking for it.");
    expect(r.body).toContain("4 placeholders across 2 pages;");
    expect(r.body).toContain("Business phone number");
    expect(r.body).toContain("alpha plumbing glendale");
    expect(r.body.indexOf("<h2>Baseline</h2>")).toBeLessThan(r.body.indexOf("Facts to add to the profile"));
    expect(r.body).not.toContain("<script>alert(1)</script>");
    expect(r.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quote&quot;");
    expect(r.body).not.toContain("beta-only fact");
    r = await o.inject({ method: "GET", url: "/api/data/alpha/profile-gaps" });
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j).toMatchObject({ assets: 2, placeholders: 4, scanned: 2, reviewerFacts: 2, truncated: false });
    expect(j.groups[0]).toMatchObject({ ask: "Business phone number", count: 3, assetCount: 2, sources: { placeholder: 2, reviewer: 1 } });
    expect(j.groups[0].assets.map((a: any) => a.id).sort()).toEqual(["alpha-1", "alpha-2"]);
    expect((await o.inject({ method: "GET", url: "/api/data/beta/profile-gaps" })).json().groups[0].ask).toBe("Beta-only fact about pricing");
    expect((await o.inject({ method: "GET", url: "/api/data/nope/profile-gaps" })).statusCode).toBe(404);
    expect((await o.inject({ method: "GET", url: "/api/data/" + encodeURIComponent("bad id!") + "/profile-gaps" })).statusCode).toBe(404);
    // no writes
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'data.%'")).rows[0].n).toBe(0);
    await app.close();
  });

  it("an editor of another client gets 404 for this client and sees only their own; a viewer can read", async () => {
    await seed();
    const app = await appFor();
    const editor = await makeUser(appRaw, "editor", { clients: ["beta"] });
    const viewer = await makeUser(appRaw, "viewer", { clients: ["alpha"] });
    const e = as(app, editor.token), v = as(app, viewer.token);
    expect((await e.inject({ method: "GET", url: "/api/data/alpha/profile-gaps" })).statusCode).toBe(404);
    let r = await e.inject({ method: "GET", url: "/data?client=alpha" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("beta-only fact about pricing");
    expect(r.body).not.toContain("alpha plumbing glendale");
    expect(r.body).not.toContain("Business phone number");
    expect(r.body).not.toContain("Alpha Co");
    expect((await e.inject({ method: "GET", url: "/api/data/beta/profile-gaps" })).json().placeholders).toBe(1);
    r = await v.inject({ method: "GET", url: "/api/data/alpha/profile-gaps" });
    expect(r.statusCode).toBe(200);
    expect(r.json().placeholders).toBe(4);
    expect((await v.inject({ method: "GET", url: "/api/data/beta/profile-gaps" })).statusCode).toBe(404);
    r = await v.inject({ method: "GET", url: "/data?client=alpha" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("Facts to add to the profile");
    expect(r.body).toContain("Business phone number");
    await app.close();
  });

  it("empty state, and a client without a website still gets the list", async () => {
    await putClient("alpha", "Alpha Co", { website: "https://alpha.example" });
    await putClient("gamma", "Gamma Co");
    await putAsset("alpha-1", "alpha", "kw", { final: { markdown: "All facts present." }, history: [{ missingFacts: [] }], bestRound: 0 });
    await putAsset("gamma-1", "gamma", "gamma kw", { final: { markdown: "[ADD: opening hours]" } });
    const app = await appFor();
    const o = as(app, (await makeUser(appRaw, "owner")).token);
    let r = await o.inject({ method: "GET", url: "/data?client=alpha" });
    expect(r.body).toContain("No missing facts. Nothing is waiting on you.");
    r = await o.inject({ method: "GET", url: "/data?client=gamma" });
    expect(r.body).toContain("This client has no website domain yet.");
    expect(r.body).toContain("1 placeholder across 1 page; 1 distinct fact.");
    expect(r.body).toContain("Opening hours");
    await app.close();
  });

  it("shows the top 40 with a note when there are more", async () => {
    await putClient("alpha", "Alpha Co", { website: "https://alpha.example" });
    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india"];
    const md = Array.from({ length: 45 }, (_, i) => `[ADD: ${words[i % 9]} ${words[Math.floor(i / 9)]} ${100 + i}x widget]`).join("\n");
    await putAsset("alpha-1", "alpha", "kw", { final: { markdown: md } });
    const app = await appFor();
    const o = as(app, (await makeUser(appRaw, "owner")).token);
    const r = await o.inject({ method: "GET", url: "/data?client=alpha" });
    expect(r.body).toContain(`Showing the ${FACTS_SHOWN} most-asked of 45 facts.`);
    const start = r.body.indexOf("Facts to add to the profile");
    const panel = r.body.slice(start, r.body.indexOf("</table>", start));
    expect((panel.match(/<tr><td>/g) ?? []).length).toBe(FACTS_SHOWN);
    await app.close();
  });

  it("the legacy import read back from Postgres gives the same report as the files", async () => {
    const rep = await importLegacy(scoped(appRaw, "all"), LEGACY);
    expect(rep.ok).toBe(true);
    const fromDb = await profileGaps(scoped(appRaw, [legacyClient.id]), legacyClient.id);
    const fromFiles = buildProfileGaps(legacyRows, legacyOpts);
    expect(fromDb.placeholders).toBe(135);
    expect({ ...fromDb, groups: fromDb.groups.map((g) => ({ ...g, assets: g.assets.map((a) => a.id).sort() })) })
      .toEqual({ ...fromFiles, groups: fromFiles.groups.map((g) => ({ ...g, assets: g.assets.map((a) => a.id).sort() })) });
  }, 60_000);
});
