/**
 * Phase 4a end to end: the real publish service and gate, the real renderer and the real
 * GitHub/Netlify connector together, against the local GitHub stand-in and real Postgres.
 * Proves the parts fit: preview on a pull request, owner authorization, merge only through the
 * gate, live check, a second page linking to the first, and rollback. No real site is touched.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createNetlifyGitConnector } from "../src/publish/netlify-git.js";
import { authorizePublish, getPublication, preparePreview, refreshPublication, requestRollback, runDuePublishes, verifyDue } from "../src/publish/service.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { makeWorld, readyAsset, type World } from "./helpers/fake-connector.js";
import { startGitHubFake, type GitHubFake } from "./helpers/github-fake.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "site");
const fx = (f: string) => readFileSync(join(FIX, f), "utf8");
const REPO = "agency/alpha"; const TOKEN = "ghp_secret_alpha";
const MD = (extra = "") => `# Kitchen remodeling in Glendale

Alpha remodels kitchens in Glendale and the Valley. A normal kitchen takes about six weeks.

[Book a call](https://alpha.example/contact)

## What is included?

- Design and permits
- Cabinets and counters

| Step | Time |
|---|---|
| Design | 2 weeks |
| Build | 4 weeks |

See our [bath remodeling](https://www.alpha.example/services/bath-remodeling) page.${extra}

## Frequently asked questions

### How long does it take?

About six weeks.
`;
const SCHEMA = [JSON.stringify({ "@context": "https://schema.org", "@type": "Service", name: "Kitchen remodeling", provider: { "@type": "LocalBusiness", name: "Alpha" } })];

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let w: World; let gh: GitHubFake;
const clock = { t: Date.parse("2027-01-13T18:00:00Z") }; // 10:00 in Los Angeles: inside the publish window

beforeAll(async () => { svc = await startServices(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(clock.t); });
afterAll(async () => { vi.useRealTimers(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); await svc?.stop(); });
beforeEach(async () => {
  await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool; appRaw = createDb(svc.appUrl, 8).pool;
  w = await makeWorld(admin, appRaw, { databaseUrl: svc.appUrl, redisUrl: svc.redisUrl }, clock);
  gh = await startGitHubFake({ [REPO]: { siteName: "alpha-site", files: { "template.html": fx("service-one.html"), "index.html": fx("index.html"), "contact.html": fx("service-one.html"), "_redirects": fx("_redirects") } } });
  gh.token(TOKEN, { repos: [REPO] });
  const real = createNetlifyGitConnector({ fetchImpl: gh.fetch, sleep: async () => {}, timeoutMs: 2000 });
  w.d.connectorFor = () => real;
  w.d.render = undefined; // the real renderer
  w.d.fetchPage = async (url) => { const u = new URL(url); const files = gh.repo(REPO).files(); const p = u.pathname.replace(/^\/|\/$/g, ""); const html = files[p ? `${p}.html` : "index.html"]; return { status: html === undefined ? 404 : 200, html: html ?? "Not found", xRobotsTag: null }; };
});
afterEach(async () => {
  // The production branch only ever moves by a merge, and the token goes nowhere but the API.
  for (const r of gh.writes()) { expect(r.path).not.toMatch(/refs\/heads\/main$/i); expect(JSON.stringify(r.body ?? "")).not.toContain("refs/heads/main"); }
  for (const r of gh.requests) if (r.host !== "api.github.com") expect(r.authorization).toBeUndefined();
  for (const l of w.logs) expect(l).not.toContain(TOKEN);
  await gh.close();
});

const session = () => ({ userId: w.owner.id, twofaAt: new Date(clock.t), via: "web" as const });
const pub = async (id: number) => (await getPublication(w.alpha, "alpha", id))!;
async function toLive(assetId: string) {
  let p = await preparePreview(w.d, w.alpha, { clientId: "alpha", assetId, userId: w.owner.id });
  expect(p.status).toBe("preparing");
  gh.repo(REPO).build(); // Netlify finishes the Deploy Preview
  p = await refreshPublication(w.d, w.alpha, { clientId: "alpha", publicationId: p.id });
  expect(p.status).toBe("preview_ready");
  await authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: session() });
  const ran = await runDuePublishes(w.d); expect(ran.failed).toEqual([]); expect(ran.published).toEqual([p.id]);
  expect((await verifyDue(w.d)).verified).toEqual([p.id]);
  return pub(p.id);
}

describe("a page goes from approved text to the live site and back", () => {
  it("previews on a pull request, merges only after the owner's authorization, checks the live page, and rolls back", async () => {
    await readyAsset(w, admin, "a1", { keyword: "kitchen remodeling", final: { slug: "/services/kitchen-remodeling", titleTag: "Kitchen Remodeling in Glendale | Alpha", metaDescription: "Kitchen remodeling in Glendale by Alpha.", h1: "Kitchen remodeling in Glendale", markdown: MD(), schema: SCHEMA } });
    const repo = gh.repo(REPO); const before = repo.files();

    let p = await preparePreview(w.d, w.alpha, { clientId: "alpha", assetId: "a1", userId: w.owner.id });
    expect(p).toMatchObject({ kind: "new", status: "preparing", targetUrl: "https://www.alpha.example/services/kitchen-remodeling", targetPath: "services/kitchen-remodeling.html" });
    expect(repo.files()).toEqual(before); // nothing on the live branch
    expect(repo.pulls).toHaveLength(1); expect(repo.pulls[0]).toMatchObject({ base: "main", state: "open", merged: false });
    expect(String(repo.pulls[0].head)).toMatch(/^seo\//);

    // Authorizing before the preview exists is refused; the publish task does nothing.
    await expect(authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: session() })).rejects.toMatchObject({ code: "not_ready" });
    expect((await runDuePublishes(w.d)).published).toEqual([]); expect(repo.files()).toEqual(before);

    repo.build();
    p = await refreshPublication(w.d, w.alpha, { clientId: "alpha", publicationId: p.id });
    expect(p.status).toBe("preview_ready"); expect(p.previewUrl).toBe("https://deploy-preview-1--alpha-site.netlify.app/services/kitchen-remodeling");
    const r = (p.draft as any).renderer; expect(r.blockers).toEqual([]);
    expect(r.files).toEqual([{ path: "services/kitchen-remodeling.html", change: "added" }]);
    expect(r.notes.join(" ")).toContain("/services/bath-remodeling"); // its page isn't live yet: shown as plain text

    // Still nothing live until the owner authorizes, and an editor or a job can't.
    expect((await runDuePublishes(w.d)).published).toEqual([]); expect(repo.files()).toEqual(before);
    await expect(authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: { userId: w.editor.id, twofaAt: new Date(clock.t), via: "web" } })).rejects.toMatchObject({ code: "not_owner" });
    await expect(authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: { ...session(), via: "job" as any } })).rejects.toMatchObject({ code: "not_web" });
    expect(repo.files()).toEqual(before);

    await authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: session() });
    expect(repo.files()).toEqual(before); // authorized is not published
    const ran = await runDuePublishes(w.d); expect(ran.failed).toEqual([]); expect(ran.published).toEqual([p.id]);
    expect(repo.pulls[0]).toMatchObject({ state: "closed", merged: true });
    const html = repo.files()["services/kitchen-remodeling.html"];
    expect(Object.keys(repo.files()).sort()).toEqual([...Object.keys(before), "services/kitchen-remodeling.html"].sort());
    for (const f of Object.keys(before)) expect(repo.files()[f]).toBe(before[f]); // no other file changed
    expect(html).toContain("<title>Kitchen Remodeling in Glendale | Alpha</title>"); expect(html).toContain('<link rel="canonical" href="https://www.alpha.example/services/kitchen-remodeling">');
    expect(html).toContain('<meta name="seo-machine-asset" content="a1">'); expect(html).toContain('href="/contact"'); expect(html).not.toContain('href="/services/bath-remodeling"');
    expect(html).toMatch(/<script type="application\/ld\+json">[\s\S]*"@type":\s*"Service"/); expect(html).not.toMatch(/\[ADD/);

    expect((await verifyDue(w.d)).verified).toEqual([p.id]);
    p = await pub(p.id); expect(p).toMatchObject({ status: "verified", canary: true });
    expect((await admin.query("SELECT source, published_at IS NOT NULL AS dated FROM tracked_urls WHERE url = $1", [p.targetUrl])).rows).toEqual([{ source: "published", dated: true }]);
    expect((await admin.query("SELECT before, after_sha256 IS NOT NULL AS has FROM revisions WHERE publication_id = $1", [p.id])).rows).toEqual([{ before: null, has: true }]);
    expect((await admin.query("SELECT used_at IS NOT NULL AS used FROM publish_authorizations WHERE publication_id = $1", [p.id])).rows).toEqual([{ used: true }]);
    expect((await runDuePublishes(w.d)).published).toEqual([]); // used once

    // Roll back: a new pull request that removes the page, through the same authorization and gate.
    let back = await requestRollback(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, userId: w.owner.id });
    expect(back.kind).toBe("rollback"); expect(repo.files()["services/kitchen-remodeling.html"]).toBe(html);
    repo.build(); back = await refreshPublication(w.d, w.alpha, { clientId: "alpha", publicationId: back.id }); expect(back.status).toBe("preview_ready");
    expect((await runDuePublishes(w.d)).published).toEqual([]); expect(repo.files()["services/kitchen-remodeling.html"]).toBe(html);
    await authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: back.id, session: session() });
    expect((await runDuePublishes(w.d)).published).toEqual([back.id]);
    expect(repo.files()).toEqual(before); // exactly the site as it was
    expect((await verifyDue(w.d)).verified).toEqual([back.id]);
    expect((await pub(p.id)).status).toBe("rolled_back");
  });

  it("a commit added to the pull request after the owner looked stops the publish", async () => {
    await readyAsset(w, admin, "a1", { keyword: "kitchen remodeling", final: { slug: "/kitchen", titleTag: "Kitchen | Alpha", metaDescription: "Kitchens.", h1: "Kitchen remodeling in Glendale", markdown: MD(), schema: SCHEMA } });
    const repo = gh.repo(REPO); const before = repo.files();
    let p = await preparePreview(w.d, w.alpha, { clientId: "alpha", assetId: "a1", userId: w.owner.id });
    repo.build(); p = await refreshPublication(w.d, w.alpha, { clientId: "alpha", publicationId: p.id });
    await authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: session() });
    repo.push(String(repo.pulls[0].head), [{ path: "kitchen.html", content: "<html>something else</html>" }]);
    const ran = await runDuePublishes(w.d);
    expect(ran.published).toEqual([]); expect(ran.failed.map((f) => f.id)).toEqual([p.id]); expect(ran.failed[0].codes).toContain("draft_changed");
    expect(repo.files()).toEqual(before); expect(repo.pulls[0].merged).toBe(false);
    expect((await pub(p.id)).status).toBe("failed");
  });

  it("a second page links to the first once the first is live", async () => {
    const f = (slug: string, md: string) => ({ slug, titleTag: `${slug} | Alpha`, metaDescription: `About ${slug}.`, h1: "Kitchen remodeling in Glendale", markdown: md, schema: SCHEMA });
    await readyAsset(w, admin, "bath", { keyword: "bath remodeling", final: f("/services/bath-remodeling", MD().replace("See our [bath remodeling](https://www.alpha.example/services/bath-remodeling) page.", "")) });
    await readyAsset(w, admin, "kitchen", { keyword: "kitchen remodeling", final: f("/services/kitchen-remodeling", MD()) });
    const first = await toLive("bath"); expect(first.status).toBe("verified");
    const second = await toLive("kitchen");
    const html = gh.repo(REPO).files()["services/kitchen-remodeling.html"];
    expect(html).toContain('href="/services/bath-remodeling"'); // the link is real now
    expect(((second.draft as any).renderer.notes as string[]).join(" ")).not.toContain("/services/bath-remodeling");
    expect(second.canary).toBe(false);
  });
});
