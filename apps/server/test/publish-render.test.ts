/** Part R (docs/PHASE-4-SPEC.md): the page renderer and the live comparison. Pure: no services needed. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { compareLive, expectedFrom, planRender, renderPage } from "../src/publish/render.js";
import type { AssetFinal, LiveState, SiteAdapterConfig } from "../src/publish/types.js";

const SITE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "site");
const read = (n: string) => readFileSync(join(SITE, n), "utf8");
const ORIGIN = "https://www.example-studio.test";
const adapter: SiteAdapterConfig = { platform: "netlify_git", siteOrigin: ORIGIN, repo: "x/y", templatePage: "service-one.html", redirectsFile: "_redirects" };
const page = (h1: string) => `<html><head><title>${h1}</title></head><body><main><h1>${h1}</h1></main></body></html>`;
const SITE_FILES: Record<string, string> = { "service-one.html": read("service-one.html"), "index.html": read("index.html"), _redirects: read("_redirects"), "contact.html": page("Contact"), "services.html": page("Services"), "work/index.html": page("Work") };

const org = { "@context": "https://schema.org", "@type": "ProfessionalService", "@id": "https://example-studio.test/#organization", name: "Fixture Studio", url: "https://example-studio.test" };
const crumbs = { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Home", item: "https://example-studio.test/" }, { "@type": "ListItem", position: 2, name: "Services", item: "https://example-studio.test/services" }, { "@type": "ListItem", position: 3, name: "New thing", item: "https://example-studio.test/services/new-thing" }] };
const MD = `# New thing for studios

First paragraph with **bold**, *italic*, \`code\` and [an outside link](https://example.org/a?b=1&c=2).

[Book a call](https://example-studio.test/contact)

## How does it work?

- One, see [services](https://www.example-studio.test/services/)
  - nested
- Two

1. First
2. Second

### A detail

> A quote.

## What does it cost?

| Client | Spend | Leads | Note |
|---|---|---|---|
| Alpha | $9,708 total | 138 | a longer note about what this row means |
| Beta | $876 | 12 | - |

See our [missing page](https://example-studio.test/services/not-there) and [this page](/services/new-thing).

## Frequently asked questions

### Is it good?

Yes & no < maybe.

### Is it quick?

Yes.

[Book a call](/contact)
`;
const base: AssetFinal = { titleTag: 'New thing "quoted" | Fixture', metaDescription: "What it's for & why.", slug: "/services/New-Thing/", h1: "New thing for studios", primaryKeyword: "new thing", markdown: MD, images: [{ altText: "x" }], schema: [JSON.stringify(org), { "@type": "Service", provider: { "@id": "https://example-studio.test/#organization" } }, JSON.stringify(crumbs)] };

type O = { kind?: "new" | "improve"; currentUrl?: string; files?: Record<string, string>; adapter?: Partial<SiteAdapterConfig> };
function run(f: Partial<AssetFinal> = {}, o: O = {}) {
  const final = { ...base, ...f }; const ad = { ...adapter, ...o.adapter }; const kind = o.kind ?? "new"; const site: Record<string, string> = { ...SITE_FILES, ...o.files };
  const plan = planRender(final, ad, { kind, currentUrl: o.currentUrl });
  const files: Record<string, LiveState> = {};
  for (const n of plan.needs) files[n] = { exists: n in site, content: site[n] ?? null, sha256: null, platformRef: null }; // only what was asked for
  return { plan, r: renderPage({ assetId: "asset-1", final, adapter: ad, kind, currentUrl: o.currentUrl, files }) };
}
const doc = (html: string) => parseHTML(html).document as any;
const text = (s: string) => run({ markdown: `# T\n\n${s}`, schema: [] }).r;

describe("a new page", () => {
  it("matches the golden page, is deterministic and hashes its own bytes", async () => {
    const { plan, r } = run();
    expect(r.blockers).toEqual([]);
    expect(plan).toMatchObject({ targetPath: "services/new-thing.html", targetUrl: `${ORIGIN}/services/new-thing`, blockers: [] });
    expect(r).toMatchObject({ targetPath: plan.targetPath, targetUrl: plan.targetUrl, extraFiles: [] });
    await expect(r.html).toMatchFileSnapshot(join(SITE, "golden-new.html"));
    expect(run().r).toEqual(r);
    expect(r.renderedSha256).toBe(createHash("sha256").update(r.html).digest("hex"));
  });

  it("asks for every file it needs", () => {
    expect(run().plan.needs).toEqual(["_redirects", "contact.html", "contact/index.html", "index.html", "service-one.html", "services.html", "services/index.html", "services/new-thing.html", "services/new-thing/index.html", "services/not-there.html", "services/not-there/index.html"]);
  });

  it("replaces the head fields, drops the template's robots and schema, and keeps the rest", () => {
    const { r } = run(); const d = doc(r.html);
    expect(r.expected).toMatchObject({ title: 'New thing "quoted" | Fixture', metaDescription: "What it's for & why.", canonical: `${ORIGIN}/services/new-thing`, h1: "New thing for studios", robots: null });
    expect(d.querySelector('meta[property="og:url"]').getAttribute("content")).toBe(`${ORIGIN}/services/new-thing`);
    expect(d.querySelector('meta[property="og:title"]').getAttribute("content")).toBe('New thing "quoted" | Fixture');
    expect(d.querySelector('meta[name="seo-machine-asset"]').getAttribute("content")).toBe("asset-1");
    expect(r.html).not.toContain('"name":"Service one"');
    expect(r.html).toContain('var t = "<main> in a script is not a tag";');
    expect(r.html).toContain('<main id="main">');
    expect(r.html).not.toContain("Old text");
  });

  it.each(["one", "a/two"])("makes relative addresses root-absolute at /%s", (slug) => {
    const { r } = run({ slug, schema: [] });
    for (const s of ['href="/assets/css/main.css"', 'src="/assets/js/main.js"', 'href="/index.html"', 'href="/service-one.html#top"', 'href="/contact.html?from=nav&amp;x=1"', 'src="/assets/img/mark.png"', 'srcset="/assets/img/mark.png 1x, /assets/img/mark@2x.png 2x"', "url(/assets/img/bg.png)", 'href="#menu"', 'href="/about"', 'href="//cdn.example.org/x"', 'href="mailto:hello@example-studio.test"']) expect(r.html).toContain(s);
  });

  it("resolves the template's own folder", () => {
    const { r } = run({}, { adapter: { templatePage: "pages/t.html" }, files: { "pages/t.html": read("service-one.html").replace("assets/css", "../assets/css") } });
    expect(r.html).toContain('href="/assets/css/main.css"'); expect(r.html).toContain('href="/pages/contact.html?');
  });
});

describe("links", () => {
  it("rewrites same-site links, keeps external ones and shows missing pages as text", () => {
    const { r } = run();
    expect(r.expected.links).toEqual(["/", "/services", "https://example.org/a?b=1&c=2", "/contact", "/services", "/services/new-thing", "/contact"]);
    expect(r.html).toContain('<a href="https://example.org/a?b=1&amp;c=2" style="color:var(--brand); font-weight:600" rel="noopener">an outside link</a>');
    expect(r.html).toContain("See our missing page and");
    expect(r.notes.join("\n")).toContain('"missing page" is shown as plain text, because its page (/services/not-there)');
    expect(r.html).toContain('<a href="/contact" class="btn btn--primary">Book a call ');
  });
  it("handles folders, .html, no scheme, look-alike hosts, mailto, anchors and hostile paths", () => {
    const r = text("[a](/work) [b](/contact.html#x) [c](example-studio.test/contact) [d](https://example-studio.test.evil.com/) [e](mailto:a@b.co) [f](#here) [g](/../../etc/passwd) [h](/\\\\evil.com) [i](/index.html)");
    expect(r.blockers).toEqual([]);
    expect(r.expected.links).toEqual(["/", "/work", "/contact#x", "/contact", "https://example-studio.test.evil.com/", "mailto:a@b.co", "https://evil.com/", "/"]);
  });
  it("a button whose page is missing becomes text", () => {
    const r = text("[Go](/nowhere)"); expect(doc(r.html).querySelector("main .btn")).toBeNull(); expect(r.html).toContain('<p class="lede">Go</p>');
  });
});

describe("hostile and odd text stays inert", () => {
  it("escapes raw HTML", () => {
    const r = text('<script>alert(1)</script> <img src=x onerror="alert(1)">\n\n## <b>x</b>\n\n`<i>`\n\n- <svg/onload=1>\n\n| <a> | b |\n|---|---|\n| </table><script> | y |');
    expect(r.blockers).toEqual([]);
    const main = r.html.split('<main id="main">')[1].split("</main>")[0];
    expect(main).not.toMatch(/<(script|img|b|i|a>)/i); expect(main).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
  it.each(["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", "vbscript:x", "ftp://x.y/z"])("blocks a %s link and prints no such address", (u) => {
    const r = text(`[x](${u})`); expect(r.blockers.join()).toContain("not allowed"); expect(r.expected.links).toEqual(["/"]);
  });
  it("does not let an address break out of its attribute", () => {
    const r = text(`[x](https://e.org/"onmouseover="alert(1)) and [y](https://e.org/'><script>)`);
    expect(Array.from(doc(r.html).querySelectorAll("main p a") as any[]).every((a) => !a.hasAttribute("onmouseover"))).toBe(true);
    expect(r.html).not.toContain("'><script>");
  });
  it("keeps broken tables, stray markers and broken links from breaking the page", () => {
    const r = text("| a | b |\n| 1 | 2 |\n\n**never closed and 5 * 3 * 2 snake_case_name \\*kept\\*");
    expect(r.html).toContain("| a | b | | 1 | 2 |"); expect(r.notes.join()).toContain("looks like a table");
    expect(r.html).toContain("**never closed and 5 * 3 * 2 snake_case_name *kept*");
    expect(text("[x](https://a b)").blockers.join()).toContain("broken");
    expect(text("![alt](/a.png)").blockers.join()).toContain("image");
    expect(text("```\ncode\n```").blockers.join()).toContain("code block");
    expect(text("| a | b |\n|---|---|\n| 1 | 2 | 3 |").html).toContain("2 | 3");
  });
  it("reads nested emphasis and lists", () => {
    expect(text("***a** b* and ***c* d** and **e *f***").html).toContain("<em><strong>a</strong> b</em> and <strong><em>c</em> d</strong> and <strong>e <em>f</em></strong>");
    const r = text("## L\n\n1. one\n   - x\n\n2. two\n\nafter"); const d = doc(r.html);
    expect(d.querySelectorAll("ol.checklist > li").length).toBe(2); expect(d.querySelector("ol.checklist > li ul li").textContent).toBe("x"); expect(r.html).toContain("<p>after</p>");
  });
  it("finishes quickly on text made to be slow", () => {
    const t = Date.now(); for (const s of ["*a **b ", "[", "_a `", "[x](", "> "]) text(s.repeat(4000)); expect(Date.now() - t).toBeLessThan(5000);
  });
  it("a </script> or <!-- in schema cannot end the block", () => {
    const { r } = run({ schema: [{ "@type": "Service", name: "</script><script>alert(1)</script><!--" }] });
    expect(r.html).not.toContain("</script><script>alert(1)"); expect(r.expected.jsonLd).toEqual(['{"@type":"Service","name":"</script><script>alert(1)</script><!--"}']);
  });
});

describe("blockers", () => {
  const cases: Array<[string, Partial<AssetFinal>, O, string]> = [
    ["no slug", { slug: "" }, {}, "no address"], ["bad characters", { slug: "a_b" }, {}, "letters, numbers"], ["dots", { slug: "../x" }, {}, "letters, numbers"], ["hidden folder", { slug: ".github/x" }, {}, "letters, numbers"],
    ["too deep", { slug: "a/b/c/d" }, {}, "three parts"], ["reserved", { slug: "assets/x" }, {}, "for its own files"], ["taken", { slug: "contact" }, {}, "already used"], ["taken by a folder", { slug: "work" }, {}, "already used"],
    ["no H1", { markdown: "text" }, {}, "no main heading"], ["two H1", { markdown: "# a\n\n# b" }, {}, "2 main headings"], ["no title", { titleTag: " " }, {}, "title is missing"], ["no description", { metaDescription: undefined }, {}, "description is missing"],
    ["placeholder in the text", { markdown: "# a\n\n[ADD: price]" }, {}, "gap to fill in"], ["placeholder in the schema", { schema: [{ "@type": "Service", name: "[ADD: x]" }] }, {}, "gap to fill in"], ["damaged placeholder in an image", { images: [{ altText: "[ADD phone" }] }, {}, "gap to fill in"],
    ["schema that is not JSON", { schema: ["{oops"] }, {}, "not valid JSON"], ["FAQPage", { schema: [{ "@graph": [{ "@type": ["WebPage", "https://schema.org/FAQPage"] }] }] }, {}, "FAQPage"], ["HowTo", { schema: [{ "@type": "HowTo" }] }, {}, "HowTo"],
    ["nested Review", { schema: [{ "@type": "Service", x: [{ "@type": "Review" }] }] }, {}, "Review"], ["aggregateRating", { schema: [{ "@type": "Product", aggregateRating: {} }] }, {}, "aggregateRating"], ["review property", { schema: [{ "@type": "Product", review: [] }] }, {}, '"review"'],
    ["two businesses", { schema: [org, { "@type": "Service", provider: { "@type": "Dentist" } }] }, {}, "2 businesses"],
    ["no template", {}, { adapter: { templatePage: "gone.html" } }, "gone.html was not found"], ["template without main", {}, { files: { "service-one.html": "<html><head></head><body></body></html>" } }, "exactly one <main>"],
    ["bad origin", {}, { adapter: { siteOrigin: "nope" } }, "public address"], ["address redirected away", {}, { files: { _redirects: "/services/* /contact 301!" } }, "never be seen"],
    ["improve without an address", {}, { kind: "improve" }, "not known"], ["improve on another site", {}, { kind: "improve", currentUrl: "https://other.test/x" }, "not a page of"], ["improve of a missing page", {}, { kind: "improve", currentUrl: "/nothing" }, "was not found"],
  ];
  it.each(cases)("%s", (_n, f, o, want) => { expect(run(f, o).r.blockers.join("\n")).toContain(want); });
});

describe("schema", () => {
  it("normalises same-site addresses and takes the home page's identity everywhere", () => {
    const { r } = run(); const ld = r.expected.jsonLd.map((x) => JSON.parse(x)); const id = `${ORIGIN}/#business`;
    expect(ld.find((x) => x["@type"] === "ProfessionalService")).toMatchObject({ "@id": id, url: ORIGIN });
    expect(ld.find((x) => x["@type"] === "Service").provider).toEqual({ "@id": id });
    expect(ld.find((x) => x["@type"] === "BreadcrumbList").itemListElement[1].item).toBe(`${ORIGIN}/services`);
    expect(r.notes.join()).toContain("same identity as the home page");
  });
});

describe("improve", () => {
  const cur = { kind: "improve" as const, currentUrl: `${ORIGIN}/service-one` };
  it("keeps the page and replaces main and the head fields when the address stays", () => {
    const { r } = run({ slug: "service-one" }, cur); const old = read("service-one.html");
    expect(r.blockers).toEqual([]); expect(r).toMatchObject({ targetPath: "service-one.html", extraFiles: [] });
    expect(r.html.slice(r.html.indexOf("<body>"), r.html.indexOf('<main id="main">'))).toBe(old.slice(old.indexOf("<body>"), old.indexOf('<main id="main">')));
    expect(r.html.slice(r.html.indexOf("</main>"))).toBe(old.slice(old.indexOf("</main>")));
    expect(r.html).not.toContain("Old text"); expect(r.html).not.toContain('"name":"Service one"');
    expect(r.expected).toMatchObject({ canonical: `${ORIGIN}/service-one`, robots: "noindex, nofollow" });
    expect(r.notes.join()).toContain("noindex"); expect(r.notes.join()).toContain("1 image");
    expect(run({ slug: "", schema: [] }, cur).r.html).toContain('"name":"Service one"'); // no new schema: the page's own stays
  });
  it("moves the page, removes the old file and adds one redirect when the address changes", () => {
    const { r } = run({}, cur);
    expect(r.blockers).toEqual([]);
    expect(r.extraFiles).toEqual([{ path: "service-one.html", content: null }, { path: "_redirects", content: read("_redirects") + "\n/service-one /services/new-thing 301\n" }]);
    expect(r.html).toContain('href="/assets/css/main.css"'); expect(r.html).toContain('href="/services/new-thing#top"');
  });
  it.each([
    ["chain into the old address", "/a /service-one 301", "redirected twice"], ["loop", "/services/new-thing /service-one 301", "redirected twice"], ["new address redirected on", "/services/new-thing/ /contact", "somewhere else"],
    ["old address already caught", "/service-* /x\n/* /index.html 200", "already has a line"], ["full address", `${ORIGIN}/x ${ORIGIN}/service-one 302`, "redirected twice"],
  ])("blocks a %s", (_n, _redirects, want) => { expect(run({}, { ...cur, files: { _redirects } }).r.blockers.join("\n")).toContain(want); });
  it("blocks a move onto an existing page, without a redirects file, or of the home page", () => {
    expect(run({ slug: "contact" }, cur).r.blockers.join()).toContain("already used");
    expect(run({}, { ...cur, adapter: { redirectsFile: undefined } }).r.blockers.join()).toContain("no redirects file");
    expect(run({}, { kind: "improve", currentUrl: ORIGIN + "/" }).r.blockers.join()).toContain("home page can't be moved");
  });
  it("keeps the home page's business schema when the asset has none", () => {
    const { r } = run({ slug: "", schema: [{ "@type": "WebPage" }] }, { kind: "improve", currentUrl: ORIGIN + "/" });
    expect(r.blockers).toEqual([]); expect(r.targetUrl).toBe(ORIGIN + "/"); expect(r.expected.jsonLd.join()).toContain("#business");
  });
});

describe("compareLive", () => {
  const { r } = run(); const fields = (html: string, x?: string | null) => compareLive(r.expected, html, { xRobotsTag: x }).map((m) => m.field);
  it("passes on its own output, also when only JSON spacing differs", () => {
    expect(expectedFrom(r.html, r.targetUrl)).toEqual(r.expected); expect(fields(r.html)).toEqual([]);
    expect(fields(r.html.replace('"@type": "Service"', '"@type":"Service"'), "max-image-preview:none, max-snippet:5")).toEqual([]);
  });
  it.each([
    ["title", (h: string) => h.replace("<title>New", "<title>Old")], ["metaDescription", (h: string) => h.replace(/(name="description" content=")/, "$1x")], ["h1", (h: string) => h.replace("New thing for studios</h1>", "Other</h1>")],
    ["canonical", (h: string) => h.replace(/rel="canonical" href="[^"]*"/, 'rel="canonical" href="/x"')], ["robots", (h: string) => h.replace("</head>", '<meta name="robots" content="noindex"></head>')],
    ["jsonLd", (h: string) => h.replace('"@type": "Service"', '"@type": "Thing"')], ["links", (h: string) => h.replace('href="/contact" class="btn', 'href="/other" class="btn')], ["imageAlts", (h: string) => h.replace("</main>", '<img src="/x.png" alt="New"></main>')],
  ] as Array<[string, (h: string) => string]>)("reports %s", (field, change) => { expect(change(r.html)).not.toBe(r.html); expect(fields(change(r.html))).toEqual([field]); });
  it("reads X-Robots-Tag and survives a page that is not ours", () => {
    expect(fields(r.html, "noindex")).toEqual(["robots"]); expect(fields(r.html, "googlebot: noindex, nofollow")).toEqual(["robots"]);
    expect(fields("Not found")).toEqual(["title", "metaDescription", "h1", "canonical", "jsonLd", "links"]);
  });
});
