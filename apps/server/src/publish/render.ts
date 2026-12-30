/**
 * Turns an approved asset into one complete static page of the client's own site
 * (docs/PHASE-4-SPEC.md, Part R). Pure code: no network, no database, no clock, so the same inputs
 * always give the same bytes (the owner's signature is bound to their SHA-256).
 *
 * The page's head, header and footer come from an existing page of the site (the template, or the
 * page being improved) and are copied byte for byte apart from the fields listed in editPage().
 * <main> is built from the asset's Markdown with classes the site's stylesheet already has:
 * page-hero, section / section--tint, split + side + prose, checklist, table-wrap + data, pull,
 * pain, cta and btn. Where long text needs something the stylesheet lacks (links inside a sentence,
 * a list with numbers) the site's own habit of a small inline style with its CSS variables is followed.
 *
 * Asset text and schema are untrusted: everything printed goes through esc() or jsonLdScript().
 */
import { createHash } from "node:crypto";
import { placeholdersIn } from "../inbox/sync.js";
import { expectedFrom } from "./compare.js";
import { esc, inlineHtml, linksIn, oneLine, parseMarkdown, plainText, type Align, type Block, type Inline, type ListBlock } from "./markdown.js";
import type { AssetFinal, FileChange, LiveState, RenderedPage, SiteAdapterConfig } from "./types.js";

export { compareLive, expectedFrom } from "./compare.js";

type Kind = "new" | "improve";
type Files = Record<string, LiveState>;

/* ------------------------------------------------------------------ the site and its addresses */

interface Site { origin: string; domain: string }
const bareHost = (h: string) => h.toLowerCase().replace(/^www\./, "");

function siteOf(adapter: SiteAdapterConfig): Site | null {
  try {
    const u = new URL(adapter.siteOrigin);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.pathname !== "/" || u.search || u.hash) return null;
    return { origin: u.origin, domain: bareHost(u.hostname) };
  } catch { return null; }
}

const RESERVED = new Set(["assets", "netlify", "scripts", "db", "node_modules"]);

function slugOf(raw: unknown): { slug: string; problem: string | null } {
  const slug = String(raw ?? "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!slug) return { slug, problem: "The page has no address (slug). Fill it in." };
  const parts = slug.split("/");
  if (parts.length > 3) return { slug, problem: `The address "/${slug}" has more than three parts. Shorten it.` };
  if (parts.some((p) => !/^[a-z0-9][a-z0-9-]*$/.test(p))) return { slug, problem: `The address "/${slug}" can only use letters, numbers and hyphens.` };
  if (RESERVED.has(parts[0])) return { slug, problem: `The address "/${slug}" starts with "${parts[0]}", a folder the site uses for its own files. Choose another one.` };
  return { slug, problem: null };
}

/** The repository files that could serve a path of the site; none when it can't be a page. */
function filesFor(pathname: string): string[] {
  let p: string; try { p = decodeURIComponent(pathname); } catch { return []; }
  p = p.replace(/^\/+|\/+$/g, "");
  if (!p) return ["index.html"];
  if (/[\\\u0000-\u001f]/.test(p) || p.split("/").some((s) => !s || s.startsWith("."))) return [];
  if (/\.html$/i.test(p)) return [p];
  const page = [`${p}.html`, `${p}/index.html`];
  return /\.[a-z0-9]+$/i.test(p) ? [p, ...page] : page;
}
const present = (files: Files, path: string) => Object.hasOwn(files, path) && files[path]?.exists === true;
const routeOf = (path: string) => "/" + path.replace(/(^|\/)index\.html$/, "").replace(/\.html$/, "");

type Target = { kind: "same"; path: string; suffix: string } | { kind: "external"; href: string } | { kind: "anchor" } | { kind: "bad"; scheme: string };

function targetOf(site: Site, href: string): Target {
  if (href.startsWith("#")) return { kind: "anchor" };
  const bare = /^[a-z0-9.-]+/i.exec(href)?.[0] ?? "";
  const h = bareHost(bare) === site.domain ? "https://" + href : href; // "monetizebrands.com/contact" without a scheme
  let u: URL; try { u = new URL(h, site.origin + "/"); } catch { return { kind: "bad", scheme: "" }; }
  if (u.protocol === "mailto:") return { kind: "external", href: u.href };
  if (u.protocol !== "http:" && u.protocol !== "https:") return { kind: "bad", scheme: u.protocol.replace(/:$/, "") };
  return bareHost(u.hostname) === site.domain ? { kind: "same", path: u.pathname, suffix: u.search + u.hash } : { kind: "external", href: u.href };
}

/** The page an improve starts from: which files could hold it. */
function currentOf(site: Site | null, currentUrl: string | undefined): { files: string[]; problem: string | null } {
  if (!currentUrl?.trim()) return { files: [], problem: "The address of the page to improve is not known." };
  if (!site) return { files: [], problem: null };
  const t = targetOf(site, currentUrl.trim());
  const files = t.kind === "same" ? filesFor(t.path) : [];
  return { files, problem: files.length ? null : `The page to improve (${oneLine(currentUrl)}) is not a page of ${site.domain}.` };
}

const crumbsIn = (schema: Array<{ value: unknown }>): Array<{ name: string; item: string }> => {
  for (const { value } of schema) for (const n of nodes(value)) if (typesOf(n).includes("breadcrumblist") && Array.isArray(n.itemListElement)) {
    const items = n.itemListElement.filter((x: any) => x && typeof x === "object")
      .map((x: any) => ({ pos: Number(x.position) || 0, name: oneLine(String(x.name ?? x.item?.name ?? "")), item: String(typeof x.item === "string" ? x.item : x.item?.["@id"] ?? "") }));
    return items.sort((a: any, b: any) => a.pos - b.pos).filter((x: any) => x.name);
  }
  return [];
};

export function planRender(final: AssetFinal, adapter: SiteAdapterConfig, o: { kind: Kind; currentUrl?: string }): { targetPath: string; targetUrl: string; needs: string[]; blockers: string[] } {
  const blockers: string[] = []; const needs = new Set<string>(["index.html"]);
  const site = siteOf(adapter);
  if (!site) blockers.push("The site's public address is missing or is not a plain web address such as https://www.example.com.");
  let { slug, problem } = slugOf(final.slug);
  let targetPath = problem ? "" : `${slug}.html`;
  if (o.kind === "improve") {
    const cur = currentOf(site, o.currentUrl);
    if (cur.problem) blockers.push(cur.problem);
    cur.files.forEach((f) => needs.add(f));
    if (cur.files.length && (!slug || routeOf(cur.files[0]) === "/" + slug)) { targetPath = cur.files[0]; problem = null; } // stays where it is
    else if (cur.files[0] === "index.html" && !problem) problem = "The home page can't be moved to another address.";
  } else if (!adapter.templatePage) blockers.push("No template page is set for this site.");
  if (problem) blockers.push(problem);
  if (adapter.templatePage && o.kind === "new") needs.add(adapter.templatePage);
  if (adapter.redirectsFile) needs.add(adapter.redirectsFile);
  if (targetPath) { needs.add(targetPath); if (!targetPath.endsWith("index.html")) needs.add(targetPath.replace(/\.html$/, "/index.html")); }
  if (site) {
    const links = [...linksIn(parseMarkdown(String(final.markdown ?? "")).blocks), ...crumbsIn(readSchema(final.schema).blocks).map((c) => c.item)];
    for (const href of links) { const t = targetOf(site, href); if (t.kind === "same") filesFor(t.path).forEach((f) => needs.add(f)); }
  }
  return { targetPath, targetUrl: site && targetPath ? site.origin + routeOf(targetPath) : "", needs: [...needs].sort(), blockers };
}

/* ------------------------------------------------------------------ schema */

/**
 * Organization, LocalBusiness and every type below them. Source: schema-dts 2.1.0 (Google's typings
 * generated from the schema.org vocabulary), read 30 December 2026.
 */
const ORG_TYPES = new Set(`AccountingService AdultEntertainment Airline AmusementPark AnimalShelter ArchiveOrganization ArtGallery Attorney Audiology AutoBodyShop AutoDealer AutoPartsStore AutoRental AutoRepair AutoWash AutomatedTeller AutomotiveBusiness Bakery BankOrCreditUnion BarOrPub BeautySalon BedAndBreakfast BikeStore BookStore BowlingAlley Brewery CafeOrCoffeeShop Campground Casino ChildCare ClothingStore CollegeOrUniversity ComedyClub CommunityHealth ComputerStore Consortium ConvenienceStore Cooperative Corporation CovidTestingFacility DanceGroup DaySpa Dentist DepartmentStore Dermatology DiagnosticLab DietNutrition Distillery DryCleaningOrLaundry EducationalOrganization Electrician ElectronicsStore ElementarySchool Emergency EmergencyService EmploymentAgency EntertainmentBusiness ExerciseGym FastFoodRestaurant FinancialService FireStation Florist FoodEstablishment FundingAgency FundingScheme FurnitureStore GardenStore GasStation GeneralContractor Geriatric GolfCourse GovernmentOffice GovernmentOrganization GroceryStore Gynecologic HVACBusiness HairSalon HardwareStore HealthAndBeautyBusiness HealthClub HighSchool HobbyShop HomeAndConstructionBusiness HomeGoodsStore Hospital Hostel Hotel HousePainter IceCreamShop IndividualPhysician InsuranceAgency InternetCafe JewelryStore LegalService Library LibrarySystem LiquorStore LocalBusiness Locksmith LodgingBusiness MedicalBusiness MedicalClinic MedicalOrganization MensClothingStore MiddleSchool Midwifery MobilePhoneStore Motel MotorcycleDealer MotorcycleRepair MovieRentalStore MovieTheater MovingCompany MusicGroup MusicStore NGO NailSalon NewsMediaOrganization NightClub Notary Nursing Obstetric OfficeEquipmentStore Oncologic OnlineBusiness OnlineMarketplace OnlineStore Ophthalmology Optician Optometric Organization Otolaryngologic OutletStore PawnShop Pediatric PerformingGroup PetStore Pharmacy Physician PhysiciansOffice Physiotherapy PlasticSurgery Plumber Podiatric PoliceStation PoliticalParty PostOffice Preschool PrimaryCare ProfessionalService Project Psychiatric PublicHealth PublicSwimmingPool RadioStation RealEstateAgent RecyclingCenter ResearchOrganization ResearchProject Resort Restaurant RoofingContractor School SearchRescueOrganization SelfStorage ShoeStore ShoppingCenter SkiResort SportingGoodsStore SportsActivityLocation SportsClub SportsOrganization SportsTeam StadiumOrArena Store TattooParlor TelevisionStation TennisComplex TheaterGroup TireShop TouristInformationCenter ToyStore TravelAgency VacationRental VeterinaryCare WholesaleStore Winery WorkersUnion`.toLowerCase().split(" "));

/** "schema:FAQPage", "https://schema.org/FAQPage" and "FAQPage" are the same thing. */
const term = (s: string) => s.trim().split(/[/:#]/).pop()!.toLowerCase();
const typesOf = (n: any): string[] => (Array.isArray(n["@type"]) ? n["@type"] : [n["@type"]]).filter((t: unknown) => typeof t === "string").map(term);
const isOrg = (n: any) => typesOf(n).some((t) => ORG_TYPES.has(t));

/** Every object inside a JSON value, outermost first. */
function nodes(v: unknown): any[] {
  const out: any[] = []; const stack: unknown[] = [v];
  while (stack.length) {
    const x = stack.pop();
    if (Array.isArray(x)) for (let i = x.length - 1; i >= 0; i--) stack.push(x[i]);
    else if (x && typeof x === "object") { out.push(x); const vs = Object.values(x); for (let i = vs.length - 1; i >= 0; i--) stack.push(vs[i]); }
  }
  return out;
}
/** A copy with every string value passed through f. fromEntries, so a "__proto__" key stays an ordinary key. */
const mapStrings = (v: unknown, f: (s: string, key: string) => string, key = ""): unknown =>
  typeof v === "string" ? f(v, key) : Array.isArray(v) ? v.map((x) => mapStrings(x, f, key)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f, k)])) : v;

function readSchema(schema: unknown): { blocks: Array<{ value: unknown }>; problems: string[] } {
  const list = schema === undefined || schema === null || schema === "" ? [] : Array.isArray(schema) ? schema : [schema];
  const blocks: Array<{ value: unknown }> = []; const problems: string[] = [];
  list.forEach((s, i) => {
    let value: unknown = s;
    if (typeof s === "string") try { value = JSON.parse(s); } catch { value = null; }
    if (value && typeof value === "object") blocks.push({ value });
    else problems.push(`Schema block ${i + 1} is not valid JSON.`);
  });
  return { blocks, problems };
}

function schemaProblems(blocks: Array<{ value: unknown }>): string[] {
  const out = new Set<string>();
  for (const n of blocks.flatMap((b) => nodes(b.value))) {
    for (const t of typesOf(n)) if (t === "faqpage" || t === "howto" || t.endsWith("review") || t.endsWith("aggregaterating")) out.add(`The schema contains a ${oneLine(String([n["@type"]].flat().find((x) => typeof x === "string" && term(x) === t)))} block, which is not allowed. Remove it.`);
    for (const k of Object.keys(n)) if (["aggregaterating", "review"].includes(term(k))) out.add(`The schema contains "${oneLine(k)}", which is not allowed. Remove it.`);
  }
  return [...out];
}

const jsonLdScript = (v: unknown) =>
  `<script type="application/ld+json">\n${JSON.stringify(v, null, 2).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")}\n</script>`;

/* ------------------------------------------------------------------ reading a page as tags, without changing a byte of the rest */

interface Attr { name: string; value: string; from: number; to: number }
interface Tag { name: string; close: boolean; from: number; to: number; attrs: Attr[]; /** script, style, title...: where its text ends */ textTo?: number; end?: number }
const RAW = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes"]);

function tagsOf(html: string): Tag[] {
  const out: Tag[] = []; let i = 0;
  while ((i = html.indexOf("<", i)) >= 0) {
    if (html.startsWith("<!--", i)) { const e = html.indexOf("-->", i + 4); if (e < 0) break; i = e + 3; continue; }
    if (html[i + 1] === "!" || html[i + 1] === "?") { const e = html.indexOf(">", i); if (e < 0) break; i = e + 1; continue; }
    const m = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(html.slice(i, i + 100));
    if (!m) { i++; continue; }
    const tag: Tag = { name: m[2].toLowerCase(), close: !!m[1], from: i, to: 0, attrs: [] };
    let j = i + m[0].length;
    const re = /[\s/]*(?:([^\s/>=][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?)/y;
    for (;;) {
      re.lastIndex = j; const a = re.exec(html); if (!a) break;
      const value = a[2] ?? a[3] ?? a[4] ?? ""; const quoted = a[2] !== undefined || a[3] !== undefined;
      const to = re.lastIndex - (quoted ? 1 : 0);
      tag.attrs.push({ name: a[1].toLowerCase(), value, from: to - value.length, to }); j = re.lastIndex;
    }
    const e = html.indexOf(">", j); if (e < 0) break;
    tag.to = i = e + 1; out.push(tag);
    if (!tag.close && RAW.has(tag.name)) {
      const c = new RegExp(`</${tag.name}[\\s/>]`, "gi"); c.lastIndex = tag.to; const end = c.exec(html); if (!end) break;
      tag.textTo = end.index; const g = html.indexOf(">", end.index); tag.end = i = g < 0 ? html.length : g + 1;
    }
  }
  return out;
}
const attr = (t: Tag, name: string) => t.attrs.find((a) => a.name === name)?.value ?? null;
const isJsonLd = (t: Tag) => t.name === "script" && !t.close && /^\s*application\/ld\+json\b/i.test(attr(t, "type") ?? "");

function jsonLdOf(html: string, tags = tagsOf(html)): Array<{ tag: Tag; value: unknown }> {
  return tags.filter(isJsonLd).map((tag) => { let value: unknown = null; try { value = JSON.parse(html.slice(tag.to, tag.textTo)); } catch { /* not readable: not a node */ } return { tag, value }; });
}

/** A relative address as a root-absolute one, seen from the page at `from`. Anything already absolute is left alone. */
function absolutise(value: string, from: string, moved: { from: string; to: string } | null): string {
  const lead = /^\s*/.exec(value)![0]; const v = value.trim();
  if (!v || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(v)) return value;
  const cut = v.search(/[?#]/); const path = cut < 0 ? v : v.slice(0, cut); const rest = cut < 0 ? "" : v.slice(cut);
  const segs = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
  if (!path) segs.push(from.split("/").pop()!); // "?x=1" means this same page
  const parts = path.split("/");
  parts.forEach((s, i) => { if (s === "..") { segs.pop(); if (i === parts.length - 1) segs.push(""); } else if (s === "." || (!s && i < parts.length - 1)) { if (i === parts.length - 1) segs.push(""); } else if (path) segs.push(s); });
  const abs = "/" + segs.join("/");
  if (moved && (abs === "/" + moved.from || abs.replace(/\/$/, "") === routeOf(moved.from))) return lead + routeOf(moved.to) + rest;
  return path.startsWith("/") ? value : lead + abs + rest;
}

const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "xlink:href", "data-src", "data-href", "data-poster"]);
const cssUrls = (css: string, f: (u: string) => string) => css.replace(/(url\(\s*)("|'|&quot;|&#39;|)([^"'()&]+)(\2\s*\))/gi, (_m, a, _q, u, z) => a + _q + f(u) + z);

type Edit = { from: number; to: number; text: string };
const applyEdits = (html: string, edits: Edit[]) => {
  let out = ""; let at = 0;
  for (const e of [...edits].sort((a, b) => a.from - b.from || a.to - b.to)) { if (e.from < at) continue; out += html.slice(at, e.from) + e.text; at = e.to; }
  return out + html.slice(at);
};

function urlEdits(html: string, tags: Tag[], skip: (t: Tag) => boolean, from: string, moved: { from: string; to: string } | null): Edit[] {
  const out: Edit[] = []; const abs = (u: string) => absolutise(u, from, moved);
  for (const t of tags) {
    if (t.close || skip(t)) continue;
    for (const a of t.attrs) {
      const v = URL_ATTRS.has(a.name) || (a.name === "data" && t.name === "object") ? abs(a.value)
        : a.name === "srcset" || a.name === "imagesrcset" ? a.value.replace(/(^|,\s+|,(?=[^\s,]+\s))(\s*)([^\s,][^\s]*)/g, (_m, c, sp, u) => c + sp + abs(u))
        : a.name === "style" ? cssUrls(a.value, abs) : a.value;
      if (v !== a.value) out.push({ from: a.from, to: a.to, text: v });
    }
    if (t.name === "style" && t.textTo) { const css = html.slice(t.to, t.textTo); const v = cssUrls(css, abs); if (v !== css) out.push({ from: t.to, to: t.textTo, text: v }); }
  }
  return out;
}

/* ------------------------------------------------------------------ <main> */

const ARROW = '<svg class="arw" width="15" height="12" viewBox="0 0 15 12" fill="none" aria-hidden="true"><path d="M1 6h12m0 0L9 2m4 4l-4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** The site's reveal-on-scroll hides a block until 8% of it is on screen, so a very tall block on a phone would never appear: only short ones get it. */
const REVEAL_MAX = 1500;
const LINK = "color:var(--brand); font-weight:600";
/** The size .split .side gives its heading, so a full-width section does not shout louder than the others. */
const SIDE_H2 = "font-size:clamp(1.6rem,2.6vw,2.15rem)";
const FAQ = /\bfaqs?\b|\b(?:frequently asked|common) questions\b/i;
const NUMBER = /^[\s$€£~≈<>+\-–—(]*\d[\d.,]*\s*(?:%|x|k|m|b|\+)?(?:\s+\S+){0,2}\)?$/i;

type LinkFn = (href: string, labelHtml: string, label: string, o?: { button?: string; style?: string }) => string;
type Section = { h: Inline[] | null; blocks: Block[] };

/** A paragraph that is only a link (bold or not): the site's button. */
function buttonOf(b: Block | undefined): { href: string; c: Inline[] } | null {
  if (b?.t !== "paragraph") return null;
  let c = b.c; while (c.length === 1 && (c[0].t === "strong" || c[0].t === "em")) c = c[0].c;
  return c.length === 1 && c[0].t === "link" ? c[0] : null;
}
const lengthOf = (b: Block): number =>
  b.t === "heading" || b.t === "paragraph" ? plainText(b.c).length : b.t === "list" ? b.items.reduce((n, i) => n + plainText(i.c).length + 30 + i.sub.reduce((m, s) => m + lengthOf(s), 0), 0)
    : b.t === "table" ? 400 : b.t === "quote" ? b.blocks.reduce((n, x) => n + lengthOf(x), 0) : 0;

class MainBuilder {
  constructor(private link: LinkFn) {}
  private text(c: Inline[], style = LINK) { return inlineHtml(c, (h, l, p) => this.link(h, l, p, { style })); }
  /** Headings are already the heaviest weight; <strong> would make a word in one lighter (site CSS: 600 against 800). */
  private title(c: Inline[]): string { const flat = (x: Inline[]): Inline[] => x.flatMap((n) => (n.t === "strong" ? flat(n.c) : "c" in n ? [{ ...n, c: flat(n.c) }] : [n])); return this.text(flat(c), ""); }
  private button(b: { href: string; c: Inline[] }, cls = "btn btn--primary") { return inlineHtml([{ t: "link", ...b }], (h, l, p) => this.link(h, l, p, { button: cls })); }

  build(blocks: Block[], crumbs: string): string {
    const start = blocks.findIndex((b) => b.t === "heading" && b.level === 1);
    const h1 = blocks[start] as Extract<Block, { t: "heading" }> | undefined;
    const body = blocks.filter((b) => !(b.t === "heading" && b.level === 1));
    const sections: Section[] = [{ h: null, blocks: [] }];
    for (const b of body) if (b.t === "heading" && b.level === 2) sections.push({ h: b.c, blocks: [] }); else sections[sections.length - 1].blocks.push(b);
    // a rule next to a heading only repeats the break between two sections
    for (const s of sections) { while (s.blocks[0]?.t === "hr") s.blocks.shift(); while (s.blocks.at(-1)?.t === "hr") s.blocks.pop(); }

    const intro = sections.shift()!;
    let n = intro.blocks.findIndex((b) => b.t !== "paragraph"); if (n < 0) n = intro.blocks.length;
    const hero = [`<section class="page-hero">`, `  <div class="wrap">`, `    ${crumbs}`, `    <h1 class="reveal">${h1 ? this.title(h1.c) : ""}</h1>`];
    intro.blocks.slice(0, n).forEach((b, i) => {
      const btn = buttonOf(b); const delay = ` data-delay="${[".05", ".1", ".15"][Math.min(i, 2)]}"`;
      hero.push(btn ? `    <div class="hero-actions reveal"${delay} style="margin-top:30px">${this.button(btn)}</div>` : `    <p class="lede reveal"${delay}>${this.text((b as any).c)}</p>`);
    });
    hero.push("  </div>", "</section>");
    if (n < intro.blocks.length) sections.unshift({ h: null, blocks: intro.blocks.slice(n) });

    const out = [hero.join("\n")];
    sections.forEach((s, i) => out.push(this.section(s, i % 2 === 1, i === sections.length - 1)));
    return out.join("\n\n");
  }

  private section(s: Section, tint: boolean, last: boolean): string {
    const h2 = s.h ? `<h2>${this.title(s.h)}</h2>` : "";
    const open = `<section class="section${tint ? " section--tint" : ""}">`;
    if (last && s.h && s.blocks.some(buttonOf) && s.blocks.length <= 4 && s.blocks.every((b) => b.t === "paragraph") && s.blocks.reduce((k, b) => k + lengthOf(b), 0) <= 500) {
      const inner = s.blocks.map((b) => { const btn = buttonOf(b); return "      " + (btn ? this.button(btn, "btn btn--onDark") : `<p>${this.text((b as any).c, "color:#fff; font-weight:600; text-decoration:underline")}</p>`); });
      return [`<section class="section">`, `  <div class="wrap">`, `    <div class="cta reveal">`, `      ${h2}`, ...inner, `    </div>`, `  </div>`, `</section>`].join("\n");
    }
    const faq = s.h && FAQ.test(plainText(s.h)) && s.blocks.some((b) => b.t === "heading");
    const content = faq ? this.questions(s.blocks) : this.column(s.blocks);
    const wide = s.blocks.some((b) => b.t === "table" && b.head.length >= 4);
    if (!s.h) return [open, `  <div class="wrap">`, content, "  </div>", "</section>"].join("\n");
    if (wide) return [open, `  <div class="wrap">`, `    <div class="section-head reveal" style="margin-bottom:26px">${h2.replace("<h2>", `<h2 style="${SIDE_H2}">`)}</div>`, content, "  </div>", "</section>"].join("\n");
    return [open, `  <div class="wrap split">`, `    <div class="side">${h2}</div>`, content, "  </div>", "</section>"].join("\n");
  }

  /** Text, lists and headings go into .prose; tables, numbered lists, quotes and buttons stand on their own between them. */
  private column(blocks: Block[]): string {
    const parts: string[] = []; let prose: string[] = []; let size = 0;
    const flush = () => { if (prose.length) parts.push(`<div class="prose${size <= REVEAL_MAX ? " reveal" : ""}">\n${prose.map((p) => "        " + p).join("\n")}\n      </div>`); prose = []; size = 0; };
    for (const b of blocks) {
      const btn = buttonOf(b); const len = lengthOf(b);
      if (btn) { flush(); parts.push(`<div class="hero-actions reveal">${this.button(btn)}</div>`); }
      else if (b.t === "paragraph") { prose.push(`<p>${this.text(b.c)}</p>`); size += len; }
      else if (b.t === "heading") { if (size > REVEAL_MAX / 2) flush(); const t = `h${Math.max(b.level, 3)}`; prose.push(`<${t}>${this.title(b.c)}</${t}>`); size += len; }
      else if (b.t === "list" && !b.ordered) { prose.push(this.bullets(b)); size += len; }
      else if (b.t === "hr") prose.push(`<hr style="width:100%; margin:8px 0; border:0; border-top:1px solid var(--line)">`);
      else { flush(); parts.push(b.t === "list" ? this.numbers(b, len <= REVEAL_MAX) : b.t === "table" ? this.table(b) : this.quote(b.blocks)); }
    }
    flush();
    return parts.length === 1 ? "    " + parts[0].replace(/\n {2}/g, "\n") : `    <div class="grid">\n${parts.map((p) => "      " + p).join("\n")}\n    </div>`;
  }

  private sub(lists: ListBlock[]): string {
    return lists.map((l) => (l.ordered
      ? `<ol style="margin:12px 0 0; padding-left:1.4em"${l.start !== 1 ? ` start="${l.start}"` : ""}>${l.items.map((i) => `<li style="display:list-item; margin-bottom:8px">${this.text(i.c)}</li>`).join("")}</ol>`
      : `<ul style="margin-top:12px">${l.items.map((i) => `<li><span>${this.text(i.c)}</span></li>`).join("")}</ul>`)).join("");
  }
  private bullets(l: ListBlock): string {
    return `<ul>\n${l.items.map((i) => `          <li><div>${this.text(i.c)}${this.sub(i.sub)}</div></li>`).join("\n")}\n        </ul>`;
  }
  /** The contact page's numbered list (01, 02...). */
  private numbers(l: ListBlock, reveal: boolean): string {
    const li = l.items.map((i, k) => `        <li><i>${String(l.start + k).padStart(2, "0")}</i><div>${this.text(i.c)}${i.sub.length ? `<div class="prose">${this.sub(i.sub)}</div>` : ""}</div></li>`);
    return `<ol class="checklist${reveal ? " reveal" : ""}" style="margin:0; padding:0; list-style:none; max-width:66ch">\n${li.join("\n")}\n      </ol>`;
  }

  /** The site's data table keeps cells on one line and to the right, which suits figures; columns of words are set to the left and may wrap. */
  private table(t: Extract<Block, { t: "table" }>): string {
    const style = t.head.map((h, k) => {
      const texts = t.rows.map((r) => plainText(r[k]).trim()).filter(Boolean); const longest = Math.max(plainText(h).length, ...texts.map((x) => x.length), 0);
      const align: Align = t.align[k] ?? (k > 0 && !(texts.length && texts.every((x) => NUMBER.test(x) || /^[-–—]$|^n\/a$/i.test(x))) ? "left" : null);
      const css = [align && (align !== "left" || k > 0) ? `text-align:${align}` : "", longest > 26 ? `white-space:normal; min-width:${longest > 60 ? 260 : 190}px` : ""].filter(Boolean).join("; ");
      return css ? ` style="${css}"` : "";
    });
    const row = (r: Inline[][], tag: string) => `<tr>${r.map((c, k) => `<${tag}${style[k]}>${this.text(c)}</${tag}>`).join("")}</tr>`;
    return `<div class="table-wrap reveal">\n        <table class="data">\n          <thead>${row(t.head, "th")}</thead>\n          <tbody>\n${t.rows.map((r) => "            " + row(r, "td")).join("\n")}\n          </tbody>\n        </table>\n      </div>`;
  }

  private quote(blocks: Block[]): string {
    const inner = blocks.map((b) => (b.t === "paragraph" ? `<p>${this.text(b.c)}</p>` : b.t === "heading" ? `<p><strong>${this.text(b.c)}</strong></p>` : b.t === "hr" ? "" : this.column([b]).trim()));
    return `<blockquote class="pull reveal" style="margin:0">${inner.join("")}</blockquote>`;
  }

  /** Questions and answers as ruled rows. Text before the first question and a button after the last one stay outside the rows. */
  private questions(blocks: Block[]): string {
    const first = blocks.findIndex((b) => b.t === "heading"); const tail = buttonOf(blocks.at(-1)) ? [blocks.at(-1)!] : [];
    const rows: Array<{ h: Inline[]; blocks: Block[] }> = [];
    for (const b of blocks.slice(first, blocks.length - tail.length)) if (b.t === "heading") rows.push({ h: b.c, blocks: [] }); else rows.at(-1)!.blocks.push(b);
    const html = rows.map((r) => {
      const plain = r.blocks.every((b) => b.t === "paragraph" && !buttonOf(b));
      const answer = plain ? r.blocks.map((b) => `          <p>${this.text((b as any).c)}</p>`).join("\n") : this.column(r.blocks).replace(/\n/g, "\n    ");
      return `        <div class="pain-row reveal" style="grid-template-columns:minmax(0,1fr); gap:10px; padding:26px 0">\n          <h3 style="font-size:1.2rem">${this.title(r.h)}</h3>\n${answer}\n        </div>`;
    });
    const before = first > 0 ? this.column(blocks.slice(0, first)) + "\n" : "";
    const after = tail.length ? `\n      <div class="hero-actions reveal" style="margin-top:12px">${this.button(buttonOf(tail[0])!)}</div>` : "";
    return `    <div class="grid">\n${before}      <div class="pain">\n${html.join("\n")}\n      </div>${after}\n    </div>`;
  }
}

/* ------------------------------------------------------------------ redirects */

/**
 * Lines of a Netlify _redirects file: "from [query=...] to [status[!]] [conditions]", "#" comments, first
 * matching line wins, and a trailing slash makes no difference.
 * https://docs.netlify.com/manage/routing/redirects/overview and .../redirect-options/ (read 30 December 2026)
 */
function redirectRules(text: string, site: Site): Array<{ line: string; from: string; to: string; status: number; force: boolean }> {
  const norm = (s: string) => {
    if (/^https?:\/\//i.test(s)) { try { const u = new URL(s); if (u.origin !== site.origin) return null; s = u.pathname; } catch { return null; } }
    return s.replace(/[?#].*$/, "").replace(/\.html$/, "").replace(/(?!^)\/+$/, "") || "/";
  };
  return text.split(/\r?\n/).flatMap((raw) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trim(); if (!line) return [];
    const tok = line.split(/\s+/); const from = norm(tok[0]); const k = tok.findIndex((t, i) => i > 0 && /^(\/|https?:\/\/)/i.test(t));
    if (from === null || !from.startsWith("/") || k < 0) return [];
    const st = /^(\d{3})(!?)$/.exec(tok[k + 1] ?? "");
    return [{ line, from, to: norm(tok[k]) ?? "", status: st ? Number(st[1]) : 301, force: !!st?.[2] }];
  });
}
function ruleMatches(pattern: string, path: string): boolean {
  const a = pattern.split("/"), b = path.split("/");
  for (let i = 0; i < a.length; i++) { if (a[i] === "*") return true; if (i >= b.length || (a[i] !== b[i] && !(a[i].startsWith(":") && b[i]))) return false; }
  return a.length === b.length;
}

/* ------------------------------------------------------------------ the page */

export function renderPage(a: { assetId: string; final: AssetFinal; adapter: SiteAdapterConfig; kind: Kind; currentUrl?: string; files: Files }): RenderedPage {
  const { final, adapter, kind, files } = a;
  const plan = planRender(final, adapter, { kind, currentUrl: a.currentUrl });
  const blockers = [...plan.blockers]; const notes: string[] = []; const extraFiles: FileChange[] = [];
  const site = siteOf(adapter); let targetPath = plan.targetPath;

  for (const p of placeholdersIn(final)) blockers.push(`There is still a gap to fill in: ${oneLine(p)}`);
  const title = oneLine(String(final.titleTag ?? "")); const description = oneLine(String(final.metaDescription ?? ""));
  if (!title) blockers.push("The page title is missing.");
  if (!description) blockers.push("The meta description is missing.");

  /* which page it is built on, and where it goes */
  let base = ""; let moved: { from: string; to: string } | null = null;
  if (kind === "improve") {
    const cur = currentOf(site, a.currentUrl).files; base = cur.find((f) => present(files, f)) ?? "";
    if (cur.length && !base) blockers.push(`The page to improve (${oneLine(a.currentUrl ?? "")}) was not found on the site.`);
    if (base && cur.includes(targetPath)) targetPath = base;
    else if (base && targetPath) moved = { from: base, to: targetPath };
  } else base = adapter.templatePage ?? "";
  if (kind === "new" && base && !present(files, base)) blockers.push(`The template page ${base} was not found on the site.`);
  if (targetPath && (kind === "new" || moved)) {
    if (!Object.hasOwn(files, targetPath)) blockers.push(`Could not check whether ${routeOf(targetPath)} is already in use.`);
    else if ([targetPath, targetPath.replace(/\.html$/, "/index.html")].some((f) => present(files, f))) blockers.push(`This address is already used by a page on the site (${routeOf(targetPath)}).`);
  }
  const targetUrl = site && targetPath ? site.origin + routeOf(targetPath) : "";

  /* redirects */
  const redirects = adapter.redirectsFile && present(files, adapter.redirectsFile) ? files[adapter.redirectsFile].content ?? "" : "";
  if (site && targetPath) {
    const rules = redirectRules(redirects, site); const to = routeOf(targetPath);
    if (moved) {
      const old = routeOf(moved.from);
      if (!adapter.redirectsFile) blockers.push("The page's address changes, but no redirects file is set for this site, so the old address would stop working.");
      for (const r of rules) {
        const go = r.status >= 300 && r.status < 400;
        if (ruleMatches(r.from, old)) blockers.push(`The redirects file already has a line for the old address (${r.line}), so the new redirect would not work.`);
        else if (go && r.to === old) blockers.push(`The redirects file already sends visitors to the old address (${r.line}); they would be redirected twice.`);
        else if (go && ruleMatches(r.from, to)) blockers.push(`The redirects file sends the new address somewhere else (${r.line}); visitors would be redirected twice or in a circle.`);
      }
      extraFiles.push({ path: moved.from, content: null });
      if (adapter.redirectsFile) extraFiles.push({ path: adapter.redirectsFile, content: `${redirects}${redirects && !redirects.endsWith("\n") ? "\n" : ""}${old} ${to} 301\n` });
      notes.push(`The page moves from ${old} to ${to}. The old address redirects to the new one.`);
      if (moved.from === old.slice(1) + ".html") notes.push(`Other pages of the site may link to /${moved.from}. Netlify's documentation does not say that a redirect for ${old} also catches that spelling, so open /${moved.from} on the preview to check it.`);
    } else if (kind === "new") {
      const r = rules.find((x) => ruleMatches(x.from, to));
      if (r?.force) blockers.push(`The redirects file sends this address somewhere else (${r.line}), so the page would never be seen.`);
    }
  }

  /* text */
  const md = parseMarkdown(String(final.markdown ?? "")); blockers.push(...md.problems); notes.push(...md.notes);
  const h1s = md.blocks.filter((b) => b.t === "heading" && b.level === 1) as Array<Extract<Block, { t: "heading" }>>;
  if (!h1s.length) blockers.push("The text has no main heading (a line starting with one #).");
  if (h1s.length > 1) blockers.push(`The text has ${h1s.length} main headings (lines starting with one #). Keep one.`);
  const h1 = h1s[0] ? oneLine(plainText(h1s[0].c)) : "";
  if (h1 && oneLine(String(final.h1 ?? "")) && oneLine(String(final.h1)) !== h1) notes.push(`The page shows the heading from the text ("${h1}"), not the separate H1 field ("${oneLine(String(final.h1))}").`);

  const dropped = new Map<string, string>();
  const samePage = (path: string): string | null => {
    if (moved && filesFor(path).includes(moved.from)) return routeOf(moved.to);
    const cand = filesFor(path);
    if (targetPath && cand.includes(targetPath)) return routeOf(targetPath);
    const hit = cand.find((f) => present(files, f));
    if (!hit) return null;
    if (hit === "index.html") return "/";
    return hit.endsWith("/index.html") && !/\.html$/i.test(path) ? path : path.replace(/\/+$/, "").replace(/\.html$/i, "").replace(/\/index$/, "") || "/";
  };
  const link: LinkFn = (href, html, label, o = {}) => {
    const t: Target = site ? targetOf(site, href) : { kind: "anchor" }; let url: string; let rel = "";
    if (t.kind === "bad") { blockers.push(`The link "${label}" uses an address that is not allowed (${oneLine(href).slice(0, 80)}). Only http, https and mailto links can be on the page.`); return html; }
    if (t.kind === "anchor") { if (site) dropped.set(href, label); return html; }
    if (t.kind === "same") {
      const p = samePage(t.path); if (p === null) { dropped.set(t.path, label); return html; }
      url = p + t.suffix;
    } else { url = t.href; rel = ' rel="noopener"'; }
    // a long label must wrap on a phone; the site's buttons keep to one line
    const attrs = o.button ? ` class="${o.button}"${label.length > 32 ? ' style="white-space:normal; text-align:center"' : ""}` : o.style ? ` style="${o.style}"` : "";
    return `<a href="${esc(url)}"${attrs}${rel}>${o.button ? esc(label) + (label.length > 32 ? "" : " " + ARROW) : html}</a>`;
  };
  // a button whose page is missing falls back to a sentence, not to a button that goes nowhere
  const main = new MainBuilder((h, l, p, o) => { const x = link(h, l, p, o); return o?.button && !x.startsWith("<a ") ? `<p class="lede">${x}</p>` : x; });

  /* schema */
  const schema = readSchema(final.schema); blockers.push(...schema.problems, ...schemaProblems(schema.blocks));
  let ld: unknown[] = schema.blocks.map((b) => b.value);
  if (site) {
    const re = new RegExp(`^https?://(?:www\\.)?${site.domain.replace(/[.\\+*?^$()[\]{}|]/g, "\\$&")}(?::\\d+)?(?=[/?#]|$)`, "i");
    ld = ld.map((v) => mapStrings(v, (s) => s.replace(re, () => site.origin)));
    const mine = ld.flatMap(nodes).filter(isOrg); const home = present(files, "index.html") ? jsonLdOf(files["index.html"].content ?? "").flatMap((x) => nodes(x.value)).filter(isOrg) : [];
    const homeId = home.map((n) => n["@id"]).find((x) => typeof x === "string" && x.trim()) as string | undefined;
    if (mine.length === 1 && homeId) {
      const id = homeId.startsWith("#") ? `${site.origin}/${homeId}` : homeId; const old = mine[0]["@id"];
      if (old !== id) {
        mine[0]["@id"] = id;
        if (typeof old === "string") ld = ld.map((v) => mapStrings(v, (s, k) => (k === "@id" && s === old ? id : s)));
        notes.push(`The business in this page's schema now uses the same identity as the home page (${id}), so search engines see one business.`);
      }
    } else if (mine.length === 1 && home.length && base !== "index.html") notes.push("The home page's business schema has no @id, so this page's business schema can't be tied to it. Adding an @id on the home page would fix that.");
  }

  if (Array.isArray(final.images) && final.images.length) notes.push(`${final.images.length} suggested image${final.images.length === 1 ? " is" : "s are"} not on the page: images are not placed yet.`);

  /* put it together */
  let html = "";
  const baseHtml = base && present(files, base) ? files[base].content : null;
  if (base && present(files, base) && baseHtml === null) blockers.push(`The page ${base} could not be read.`);
  if (baseHtml !== null && site) {
    const mainHtml = main.build(md.blocks, crumbsHtml(readSchema(ld).blocks, h1, link));
    const r = editPage({ html: baseHtml, path: base, kind, moved, title, description, canonical: targetUrl, assetId: a.assetId, ld, mainHtml });
    html = r.html; blockers.push(...r.problems); notes.push(...r.notes);
    for (const [to, label] of dropped) notes.push(`The link "${label}" is shown as plain text, because its page (${to}) is not on the site.`);
  }
  return {
    targetUrl, targetPath, html, renderedSha256: createHash("sha256").update(html, "utf8").digest("hex"), expected: expectedFrom(html, targetUrl),
    extraFiles, blockers: [...new Set(blockers)], notes: [...new Set(notes)],
  };
}

/** Home / Services / This page, from the asset's own breadcrumb schema. A step whose page is missing is left as text. */
function crumbsHtml(ld: Array<{ value: unknown }>, h1: string, link: LinkFn): string {
  const steps = crumbsIn(ld).slice(0, -1); if (!steps.length) steps.push({ name: "Home", item: "/" });
  return `<div class="crumbs">${steps.map((s) => (s.item ? link(s.item, esc(s.name), s.name) : esc(s.name)) + "<span>/</span>").join("")}${esc(h1)}</div>`;
}

/**
 * The site page with its fields and <main> replaced. New: the template's robots meta and JSON-LD go, and relative
 * addresses become root-absolute. Improve: everything else stays; addresses change only when the page moves.
 */
function editPage(o: { html: string; path: string; kind: Kind; moved: { from: string; to: string } | null; title: string; description: string; canonical: string; assetId: string; ld: unknown[]; mainHtml: string }): { html: string; problems: string[]; notes: string[] } {
  const { html, kind } = o; const problems: string[] = []; const notes: string[] = []; const tags = tagsOf(html); const bad = (m: string) => { problems.push(`${o.path}: ${m}`); return { html: "", problems, notes }; };
  const headOpen = tags.find((t) => t.name === "head" && !t.close), headClose = tags.find((t) => t.name === "head" && t.close);
  const mains = tags.filter((t) => t.name === "main" && !t.close), mainEnds = tags.filter((t) => t.name === "main" && t.close);
  if (!headOpen || !headClose) return bad("the page has no complete <head>.");
  if (mains.length !== 1 || mainEnds.length !== 1 || mainEnds[0].from < mains[0].to) return bad("the page needs exactly one <main> section.");
  const [mainOpen] = mains, [mainClose] = mainEnds;
  const inHead = tags.filter((t) => t.from >= headOpen.to && t.from < headClose.from && !t.close);
  const inMain = (t: Tag) => t.from >= mainOpen.to && t.from < mainClose.from;
  if (tags.some((t) => t.name === "base" && !t.close)) return bad("the page uses a <base> tag, which this renderer can't handle.");

  const edits: Edit[] = []; const gone = new Set<Tag>(); const add: string[] = [];
  const remove = (t: Tag) => { gone.add(t); const end = t.end ?? t.to; edits.push({ from: t.from, to: html[end] === "\n" ? end + 1 : end, text: "" }); };
  /** The first match is replaced, repeats go, and a required field that is missing is added. */
  const set = (found: Tag[], tag: string, required: boolean) => {
    if (found[0]) { edits.push({ from: found[0].from, to: found[0].end ?? found[0].to, text: tag }); gone.add(found[0]); found.slice(1).forEach(remove); } else if (required) add.push(tag);
  };
  const metas = (key: "name" | "property", v: string) => inHead.filter((t) => t.name === "meta" && [attr(t, "name"), attr(t, "property")].some((x) => x?.trim().toLowerCase() === v) && (key === "property" || attr(t, "name") !== null));
  set(inHead.filter((t) => t.name === "title"), `<title>${esc(o.title)}</title>`, true);
  set(metas("name", "description"), `<meta name="description" content="${esc(o.description)}">`, true);
  set(inHead.filter((t) => t.name === "link" && (attr(t, "rel") ?? "").toLowerCase().split(/\s+/).includes("canonical")), `<link rel="canonical" href="${esc(o.canonical)}">`, true);
  for (const [p, v] of [["og:title", o.title], ["og:description", o.description], ["og:url", o.canonical]]) set(metas("property", p), `<meta property="${p}" content="${esc(v)}">`, false);
  for (const [p, v] of [["twitter:title", o.title], ["twitter:description", o.description]]) set(metas("property", p), `<meta name="${p}" content="${esc(v)}">`, false);
  metas("name", "seo-machine-asset").forEach(remove);
  add.push(`<meta name="seo-machine-asset" content="${esc(o.assetId)}">`);

  const robots = [...metas("name", "robots"), ...metas("name", "googlebot")];
  if (kind === "new") robots.forEach(remove);
  else if (robots.some((t) => /noindex|none/i.test(attr(t, "content") ?? ""))) notes.push("This page is marked noindex on the site and stays that way: Google will not show it until that is removed.");

  // The new schema replaces the page's own. An improve keeps what it can't replace: all of it when the asset has no schema, and the business block when the asset has none.
  const orgHere = o.ld.flatMap(nodes).some(isOrg); let kept = 0;
  for (const x of jsonLdOf(html, tags)) {
    if (inMain(x.tag)) continue;
    const orgs = nodes(x.value).filter(isOrg).length;
    if (kind === "improve" && (!o.ld.length || (orgs && !orgHere))) { kept += orgs; continue; }
    remove(x.tag);
  }
  const total = kept + o.ld.flatMap(nodes).filter(isOrg).length;
  if (total > 1) problems.push(`The schema describes ${total} businesses (Organization or LocalBusiness types). A page may describe one.`);
  add.push(...o.ld.map(jsonLdScript));
  edits.push({ from: headClose.from, to: headClose.from, text: add.join("\n") + "\n" });

  if (kind === "improve") {
    const lost = new Map<string, number>(); for (const t of tags) if (inMain(t) && !t.close && ["img", "form", "iframe", "video", "script"].includes(t.name)) lost.set(t.name, (lost.get(t.name) ?? 0) + 1);
    const words: Record<string, string> = { img: "image", form: "form", iframe: "embedded frame", video: "video", script: "script" };
    notes.push("The whole main part of the current page is replaced by the approved text." + (lost.size ? ` These are removed with it: ${[...lost].map(([k, n]) => `${n} ${words[k]}${n === 1 ? "" : "s"}`).join(", ")}.` : ""));
  }
  edits.push({ from: mainOpen.to, to: mainClose.from, text: `\n\n${o.mainHtml}\n\n` });
  if (kind === "new" || o.moved) edits.push(...urlEdits(html, tags, (t) => gone.has(t) || inMain(t), o.path, o.moved));
  return { html: applyEdits(html, edits), problems, notes };
}
