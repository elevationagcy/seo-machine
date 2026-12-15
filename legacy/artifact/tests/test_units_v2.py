"""v2 unit tests: HTML extractor (realistic + hostile), page audit, CSV parser (Keyword Planner UTF-16 with title
rows, Search Console Pages.csv, Ahrefs with quoted commas), word diff, opportunity rules, results joins,
asset types as data, prompt layers, changes parsing, URL helpers, v1 asset compatibility."""
import json
import sys
from common import browser_page, Checks, FIXTURE
from fixtures import REALISTIC_HTML, HOSTILE_HTML, KP_TSV, GSC_PAGES, GSC_PAGES_OLD, GSC_QUERIES, QUERY_PAGE_CSV, AHREFS_CSV, utf16le_bom

c = Checks()
fx = json.loads(FIXTURE.read_text())
with browser_page() as (page, errors):
    page.wait_for_timeout(300)
    ev = page.evaluate

    # ---------- HTML extractor: realistic page ----------
    ex = ev("([h]) => __seoam.Extract.fromHtml(h, 'https://monetizebrands.com/service-meta-ads')", [REALISTIC_HTML])
    c.ok(ex["title"] == "Meta Ads Agency in Los Angeles | Monetize Brands", f"extract: title {ex['title']!r}")
    c.ok(ex["metaDescription"].startswith("Meta ads agency in Los Angeles"), "extract: meta description (case-insensitive name)")
    c.ok(ex["canonical"] == "https://monetizebrands.com/service-meta-ads/", "extract: canonical")
    c.ok(ex["noindex"] is True, "extract: robots noindex detected")
    c.ok(ex["h1"] == "Facebook and Instagram are a creative auction." and ex["h1Count"] == 1, "extract: first h1 and count")
    c.ok(ex["headings"] == [{"level": 2, "text": "How Meta ads work for service businesses"}, {"level": 3, "text": "What happens on the first call"}], f"extract: h2/h3 outline {ex['headings']}")
    t = ex["text"]
    c.ok("# Facebook and Instagram" in t and "## How Meta ads work" in t and "### What happens" in t, "extract: headings kept as markdown in text")
    c.ok("- Short-form video shot in-house\n- Lead forms routed to the CRM" in t, "extract: list items as '- ' lines")
    c.ok("Sidebar promo" not in t and "Footer text" not in t and "Home" not in t.split("\n")[0], "extract: main preferred; nav/aside/footer excluded")
    c.ok("__inlineScriptRan" not in t and ".hero" not in t, "extract: script/style text excluded")
    c.ok(set(ex["schemaTypes"]) == {"ProfessionalService", "BreadcrumbList", "WebPage", "FAQPage"} and ex["schemaInvalid"] == 1, f"extract: JSON-LD @graph types {ex['schemaTypes']}, broken block counted")
    hrefs = [l["href"] for l in ex["internalLinks"]]
    c.ok("https://monetizebrands.com/contact" in hrefs and "https://monetizebrands.com/services" in hrefs and "https://monetizebrands.com/privacy" in hrefs, f"extract: internal links resolved {hrefs}")
    c.ok(not any("other-site.com" in h for h in hrefs), "extract: external links dropped")
    c.ok(ex["images"] == [{"alt": "Meta ads team reviewing creative"}, {"alt": None}], f"extract: image alts {ex['images']}")
    c.ok(40 <= ex["wordCount"] <= 120, f"extract: word count {ex['wordCount']}")
    c.ok(ev("() => window.__inlineScriptRan === undefined"), "extract: inline script in parsed page did not run")
    # body fallback when no <main>
    fb = ev("() => __seoam.Extract.fromHtml('<body><nav>Menu link</nav><header>Logo text</header><div><h1>Plumber in Glendale</h1><p>We fix drains.</p></div><form>Email field</form><footer>Copyright</footer></body>', 'https://x.com/')")
    c.ok("We fix drains." in fb["text"] and "Menu link" not in fb["text"] and "Logo text" not in fb["text"] and "Email field" not in fb["text"] and "Copyright" not in fb["text"], f"extract: body fallback strips chrome {fb['text']!r}")

    # ---------- HTML extractor: hostile page ----------
    hx = ev("([h]) => __seoam.Extract.fromHtml(h, 'https://monetizebrands.com/x')", [HOSTILE_HTML])
    page.wait_for_timeout(400)
    pwned = ev("() => Object.keys(window).filter(k => k.startsWith('__pwned'))")
    c.ok(pwned == [], f"hostile: nothing executed (no __pwned globals) {pwned}")
    c.ok(not any(l["href"].startswith("javascript") for l in hx["internalLinks"]), "hostile: javascript: link not extracted")
    c.ok(hx["title"] == "Hostile <page>" and "Hello there <script>" == hx["h1"], f"hostile: entities decoded to plain text {hx['title']!r} {hx['h1']!r}")
    c.ok("__pwned4" not in hx["text"] and "__pwned9" not in hx["text"], "hostile: script bodies not in text")
    c.ok("<img src=x onerror=alert(1)>" in hx["text"], "hostile: literal markup survives as text (escaped later on display)")
    c.ok(all(isinstance(v, (str, int, bool, list, type(None))) for v in hx.values()), "hostile: extractor returns plain data only")
    # rendering a snapshot through the app helpers never creates elements from it
    n = ev("""([h]) => { const s = __seoam.Extract.fromHtml(h, 'https://monetizebrands.com/x'); const box = document.createElement('div');
      box.appendChild(__seoam.MD ? document.createTextNode(s.text) : null); document.body.appendChild(box);
      const bad = box.querySelectorAll('*').length; box.remove(); return bad; }""", [HOSTILE_HTML])
    c.ok(n == 0, "hostile: text inserted as a text node creates no elements")

    # ---------- page audit ----------
    client = dict(fx, id="mb")
    aud = ev("""([h, c]) => { const s = Object.assign(__seoam.Extract.fromHtml(h, 'https://monetizebrands.com/service-meta-ads'), {id:'a', source:'paste-html'});
       return __seoam.PageAudit.run(s, {client: c, banned: DEFAULT_BANNED, snapshots: [s]}); }""", [REALISTIC_HTML, client])
    rules = {a["rule"]: a["severity"] for a in aud}
    print(rules)
    c.ok(rules.get("noindex") == "high" and rules.get("thin") == "high", "audit: noindex and thin content are high")
    c.ok(rules.get("schema-retired") == "medium" and "schema-invalid" in rules, "audit: retired FAQPage and broken JSON-LD flagged")
    c.ok(rules.get("img-alt") == "medium", "audit: image without alt")
    c.ok("internal-links" not in rules, "audit: enough internal links -> no finding")
    c.ok(all(a.get("fix") for a in aud), "audit: every finding has a one-line fix")
    tmpl = ev("""([c]) => { const mk = (i, h2s, body) => ({id:'p'+i, url:'https://monetizebrands.com/p'+i, title:'T'+i, metaDescription:'', h1:'Glendale page '+i, h1Count:1, headings:h2s.map(t=>({level:2,text:t})), text:body, wordCount:body.split(' ').length, schemaTypes:['ProfessionalService'], internalLinks:[{href:'/a'},{href:'/b'}], images:[], source:'paste-html'});
       const body = Array.from({length:60}, (_, j) => 'Our team handles meta ads for owners who want booked calls step ' + j + '.').join(' ');
       const ps = [mk(1, ['Why choose us', 'Our process', 'Get started'], body), mk(2, ['Why choose us', 'Our process', 'Get started'], body), mk(3, ['Why choose us', 'Our process', 'Get started'], body + ' extra')];
       const f = __seoam.PageAudit.run(ps[0], {client: c, banned: DEFAULT_BANNED, snapshots: ps}); return f.map(x => x.rule + ':' + x.severity); }""", [client])
    c.ok("templated-headings:high" in tmpl, f"audit: same H2 list on 3 pages = templated headings, high {tmpl}")
    c.ok("near-duplicate:high" in tmpl, "audit: near-duplicate body across snapshots")
    c.ok(any(x.startswith("slogan-headings") for x in tmpl), "audit: slogan-style headings (no service/area/industry words)")
    rev = ev("""([c]) => __seoam.PageAudit.run({id:'r', url:'https://x.com/r', title:'A title that is long enough here', metaDescription:'', h1:'Meta ads in Glendale', h1Count:2, headings:[{level:3,text:'Meta ads'}], text:'Short.', wordCount:1, schemaTypes:['AggregateRating','Review'], internalLinks:[], images:[], source:'paste-html'}, {client:c, snapshots:[]}).map(x => x.rule + ':' + x.severity)""", [client])
    c.ok("schema-review:high" in rev and "h1-count:medium" in rev and "heading-order:medium" in rev and "meta-missing:high" in rev and "internal-links:medium" in rev and "schema-org:medium" in rev, f"audit: review markup, two H1s, H3 before H2, no meta, no internal links {rev}")
    copy = ev("""([c]) => __seoam.PageAudit.run({id:'d', url:'https://x.com/d', title:'Meta ads Glendale', metaDescription:'x', h1:'Meta ads', text:'We unlock growth — fast. It is not just ads, it is a system.', wordCount:300, headings:[], source:'paste-text'}, {client:c, banned: DEFAULT_BANNED, snapshots:[]}).map(x => x.rule)""", [client])
    c.ok("copy-dash" in copy and "copy-banned" in copy and "schema-none" not in copy, f"audit: dash/banned checks; pasted text skips schema/link checks {copy}")

    # ---------- CSV ----------
    kp = ev("""([bytes]) => { const buf = new Uint8Array(bytes).buffer; const text = __seoam.CSV.decode(buf); const rows = __seoam.CSV.parse(text);
       const hi = __seoam.CSV.findHeader(rows); const map = __seoam.CSV.autoMap(rows[hi]); return {hi, map, recs: __seoam.CSV.records(rows, hi, map), delim: __seoam.CSV.sniff(text), src: __seoam.CSV.guessSource(rows[hi])}; }""", [utf16le_bom(KP_TSV)])
    c.ok(kp["delim"] == "\t" and kp["hi"] == 2, f"csv: Keyword Planner UTF-16 decoded, tab-delimited, header after 2 title rows {kp['hi']}")
    c.ok(kp["map"]["keyword"] == 0 and kp["map"]["volume"] == 2 and kp["map"]["difficulty"] == 6 and kp["map"]["cpc"] == 8, f"csv: KP columns mapped {kp['map']}")
    c.ok(kp["recs"][0] == {"keyword": "meta ads agency los angeles", "url": "", "volume": 140, "difficulty": 45, "cpc": 15.33, "clicks": None, "impressions": None, "ctr": None, "position": None}, f"csv: KP record {kp['recs'][0]}")
    c.ok(kp["recs"][2]["volume"] == 1300 and kp["src"] == "Google Ads Keyword Planner", "csv: '1,300' parsed; source guessed")
    nobom = ev("([bytes]) => __seoam.CSV.decode(new Uint8Array(bytes).buffer).slice(0, 13)", [list("Keyword\tVol\n".encode("utf-16-le"))])
    c.ok(nobom == "Keyword\tVol\n", "csv: UTF-16 without BOM detected by zero bytes")
    gp = ev("""([t]) => { const rows = __seoam.CSV.parse(t); const hi = __seoam.CSV.findHeader(rows); const map = __seoam.CSV.autoMap(rows[hi]); return {map, recs: __seoam.CSV.records(rows, hi, map)}; }""", [GSC_PAGES])
    c.ok(gp["map"] == {"url": 0, "clicks": 1, "impressions": 2, "ctr": 3, "position": 4}, f"csv: Search Console Pages.csv mapped {gp['map']}")
    c.ok(gp["recs"][1]["ctr"] == 1.56 and gp["recs"][1]["position"] == 8.4 and gp["recs"][0]["url"] == "https://monetizebrands.com/", "csv: CTR percent and position parsed")
    ah = ev("""([t]) => { const rows = __seoam.CSV.parse(t); const hi = __seoam.CSV.findHeader(rows); const map = __seoam.CSV.autoMap(rows[hi]); return {rows, map, recs: __seoam.CSV.records(rows, hi, map)}; }""", [AHREFS_CSV])
    c.ok(ah["recs"][0]["keyword"] == "meta ads agency, los angeles" and ah["recs"][0]["volume"] == 1200, f"csv: Ahrefs quoted comma in keyword and '1,200' volume {ah['recs'][0]}")
    c.ok(ah["recs"][1]["keyword"] == 'facebook ads "expert" glendale', "csv: doubled quotes unescaped")
    c.ok(ah["map"]["difficulty"] == 3 and ah["map"]["position"] == 6 and ah["map"]["url"] == 7 and ah["recs"][0]["position"] == 7, f"csv: Ahrefs KD / current position / current URL mapped {ah['map']}")
    c.ok(ah["recs"][2]["position"] is None and ah["recs"][2]["url"] == "", "csv: empty cells -> null")
    ml = ev("() => __seoam.CSV.parse('a,b\\n\"line one\\nline two\",2\\r\\nx,\"\"\\n')")
    c.ok(ml == [["a", "b"], ["line one\nline two", "2"], ["x", ""]], f"csv: newline inside quotes, CRLF {ml}")
    c.ok(ev("() => __seoam.CSV.isZip(new Uint8Array([0x50,0x4b,3,4,0]).buffer)"), "csv: zip detected")
    nums = ev("() => ['1.2K', '$3.40', '12%', '<10', '10K – 100K', '1,234.5', '-', 'n/a'].map(__seoam.CSV.num)")
    c.ok(nums == [1200, 3.4, 12, 10, 10000, 1234.5, None, None], f"csv: number parsing {nums}")

    # ---------- keyword merge + opportunity ----------
    mg = ev("""([t]) => { const rows = __seoam.CSV.parse(t); const hi = __seoam.CSV.findHeader(rows); const map = __seoam.CSV.autoMap(rows[hi]); const recs = __seoam.CSV.records(rows, hi, map);
       const kws = [{id:'k1', keyword:'Meta ads agency, Los Angeles', funnel:'bottom', status:'new'}, {id:'k2', keyword:'seo agency glendale', cannibalizes:'https://monetizebrands.com/service-seo', status:'done'}];
       return __seoam.KwData.merge(kws, recs, {source:'Ahrefs', addNew:true}); }""", [AHREFS_CSV])
    k1 = next(k for k in mg["keywords"] if k["id"] == "k1")
    c.ok(mg["updated"] == 2 and mg["added"] == 1, f"merge: matched by normalised text, 1 new {mg['updated']}/{mg['added']}")
    c.ok(k1["metrics"]["volume"] == 1200 and k1["metrics"]["position"] == 7 and k1["metrics"]["source"] == "Ahrefs" and k1["metrics"]["importedAt"], "merge: metrics stored with source and importedAt")
    c.ok(k1["cannibalizes"] == "https://monetizebrands.com/service-meta-ads" and k1["overlapSetBy"] == "import", "merge: ranking 5-20 with traffic sets the overlap URL")
    k2 = next(k for k in mg["keywords"] if k["id"] == "k2")
    c.ok(k2["cannibalizes"] == "https://monetizebrands.com/service-seo" and k2["status"] == "done", "merge: existing overlap and fields kept")
    new = [k for k in mg["keywords"] if k.get("source") == "import"]
    c.ok(len(new) == 1 and new[0]["status"] == "new" and new[0]["metrics"]["volume"] == 150, "merge: new keyword source import")
    noadd = ev("""() => __seoam.KwData.merge([{id:'a', keyword:'x'}], [{keyword:'y', volume:10}], {addNew:false})""")
    c.ok(noadd["added"] == 0 and noadd["skipped"] == 1, "merge: addNew false skips unknown keywords")
    cap = ev("""() => __seoam.KwData.merge([], Array.from({length: 400}, (_, i) => ({keyword: 'kw ' + i, impressions: i})), {maxNew: 300})""")
    c.ok(cap["added"] == 300 and cap["skipped"] == 100 and cap["keywords"][0]["metrics"]["impressions"] == 399, "merge: new keywords capped at 300, top by impressions")
    opp = ev("""() => { const o = __seoam.KwData.opportunity; return [
       o({metrics:{position:8, impressions:300}}).code, o({metrics:{position:3, impressions:300}}).code, o({}).code, o({metrics:{difficulty:45, volume:500}}).code,
       o({metrics:{difficulty:45, volume:500}}, {maturity:'established'}).code, o({funnel:'bottom', metrics:{volume:0, difficulty:5}}).label, o({metrics:{position:25, impressions:5}}).code, o({metrics:{position:12, impressions:0}}).code ]; }""")
    c.ok(opp == ["improve", "protect", "unknown", "later", "go", "Go (bottom of funnel)", "go", "go"], f"opportunity rules {opp}")
    c.ok("not a reason to skip a bottom-of-funnel keyword" in ev("() => __seoam.KwData.RULES"), "opportunity: course rule stated")

    # ---------- results joins ----------
    res = ev("""([gp, gpo, gq, qp]) => { const C = __seoam.CSV, R = __seoam.Results;
       const recs = (t) => { const rows = C.parse(t); const hi = C.findHeader(rows); return C.records(rows, hi, C.autoMap(rows[hi])); };
       const site = 'https://monetizebrands.com';
       const s1 = R.snapshotDoc('mb', 'pages', '2026-09-01', 'Jun-Aug', recs(gpo), site).doc;
       const s2r = R.snapshotDoc('mb', 'pages', '2026-12-01', 'Sep-Nov', recs(gp), site);
       const q1 = R.snapshotDoc('mb', 'queries', '2026-12-01', 'Sep-Nov', recs(gq), site).doc;
       const q2 = R.snapshotDoc('mb', 'queries', '2026-12-02', 'with pages', recs(qp), site).doc;
       const now = Date.parse('2026-12-04T00:00:00Z');
       const client = {id:'mb', website: site, keywords:[{id:'k', keyword:'Meta ads agency Los Angeles'}, {id:'k2', keyword:'not searched'}]};
       const assets = [
         {id:'a1', keyword:'meta ads agency los angeles', published:true, publishedUrl: site + '/services/meta-ads-agency-los-angeles', publishedAt:'2026-10-01T00:00:00Z', final:{slug:'/services/meta-ads-agency-los-angeles'}},
         {id:'a2', keyword:'old page', published:true, publishedUrl: site + '/old-page', publishedAt:'2026-06-01T00:00:00Z', final:{}},
         {id:'a3', keyword:'draft', published:false, final:{slug:'/x'}} ];
       const pages = [{id:'mb--service-meta-ads', url: site + '/service-meta-ads/', title:'Meta Ads'}, {id:'mb--about', url:'https://monetizebrands.com/about', title:'About'}];
       const rows = R.pages(client, assets, pages, [s1, s2r.doc, q1], now);
       const qs = R.queries(client, [q1, s1]);
       return {otherSite: s2r.otherSite, docId: s2r.doc.id, keys: s2r.doc.rows.map(r => r.key), rows: rows.map(r => ({url: r.url, asset: r.asset && r.asset.id, clicks: r.latest && r.latest.clicks, pos: r.latest && r.latest.position, dClicks: r.dClicks, dPos: r.dPosition, days: r.days, acts: r.actions.map(a => a.code), series: r.series.map(s => s.impressions)})),
         qs: qs.map(q => ({k: q.keyword.keyword, pos: q.latest.position, imp: q.latest.impressions, missing: !!q.latest.missing})),
         cannib: R.cannibalisation([q1, q2], site), hasPage: R.hasPageColumn([q2]) }; }""", [GSC_PAGES, GSC_PAGES_OLD, GSC_QUERIES, QUERY_PAGE_CSV])
    print(json.dumps(res["rows"], indent=0)[:1500])
    c.ok(res["otherSite"] == 1 and not any("some-other-site" in k for k in res["keys"]), "results: rows for other sites left out of the snapshot")
    c.ok(res["docId"] == "mb--2026-12-01--pages" and res["keys"][0] == "https://monetizebrands.com/", "results: snapshot id clientId--date--kind, sorted by impressions")
    by = {r["url"]: r for r in res["rows"]}
    sm = by["https://monetizebrands.com/service-meta-ads/"]
    c.ok(sm["clicks"] == 14 and sm["dClicks"] == 5 and sm["dPos"] == -2.8 and sm["series"] == [700, 900], f"results: snapshot page joined despite trailing slash, deltas {sm}")
    c.ok(sm["acts"] == ["improve"], f"results: position 8.4 with impressions -> improve {sm['acts']}")
    a1 = by["https://monetizebrands.com/services/meta-ads-agency-los-angeles"]
    c.ok(a1["asset"] == "a1" and a1["acts"] == ["title"] and a1["days"] == 64, f"results: published asset joined; 640 impressions, CTR 0.31% at 3.1 -> rewrite title {a1}")
    a2 = by["https://monetizebrands.com/old-page"]
    c.ok(a2["acts"] == ["merge"] and a2["clicks"] == 0, f"results: 90+ days, no impressions -> merge or remove {a2}")
    ab = by["https://monetizebrands.com/about"]
    c.ok(ab["pos"] == 22 and ab["acts"] == [], "results: www/trailing-slash variants match; position 22 -> no action")
    c.ok(not any(r["asset"] == "a3" for r in res["rows"]), "results: unpublished assets not listed")
    c.ok(res["qs"][0]["pos"] == 9.3 and res["qs"][0]["imp"] == 410 and res["qs"][1]["missing"], f"results: queries join by normalised keyword {res['qs']}")
    c.ok(len(res["cannib"]) == 1 and res["cannib"][0]["query"] == "meta ads agency los angeles" and len(res["cannib"][0]["pages"]) == 2 and res["hasPage"], f"results: two URLs for one query -> possible cannibalisation {res['cannib']}")
    big = ev("""() => { const recs = Array.from({length: 3000}, (_, i) => ({url: 'https://monetizebrands.com/a-really-long-path/segment-' + i + '/another-segment-here', clicks: i % 7, impressions: i, ctr: 1, position: 10})); const d = __seoam.Results.snapshotDoc('mb', 'pages', '2026-12-01', 'x', recs, 'https://monetizebrands.com').doc; return {n: d.rows.length, top: d.rows[0].impressions, size: JSON.stringify(d).length}; }""")
    c.ok(big["n"] <= 2000 and big["top"] == 2999 and big["size"] < 200000, f"results: capped at 2,000 rows (and under 200 KB), top by impressions {big}")

    # ---------- word diff ----------
    d = ev("() => __seoam.Diff.text('the quick brown fox jumps over the lazy dog', 'the quick red fox leaps over the lazy dog today')")
    before = " ".join(r["text"] for r in d["runs"] if r["t"] != "ins")
    after = " ".join(r["text"] for r in d["runs"] if r["t"] != "del")
    c.ok(d["mode"] == "word" and before == "the quick brown fox jumps over the lazy dog" and after == "the quick red fox leaps over the lazy dog today", f"diff: runs rebuild both sides {d['runs']}")
    c.ok([r["t"] for r in d["runs"]].count("eq") == 3 and any(r["t"] == "del" and r["text"] == "brown" for r in d["runs"]), "diff: minimal word-level edits")
    lcs = ev("""() => { const rnd = (s) => () => (s = (s * 16807) % 2147483647) / 2147483647; const r = rnd(7);
       const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa'.split(' ');
       const a = Array.from({length: 5000}, () => words[Math.floor(r() * 10)]); const b = a.filter(() => r() > 0.1).concat(['tail']);
       const t0 = performance.now(); const d = __seoam.Diff.text(a.join(' '), b.join(' ')); const ms = performance.now() - t0;
       const eq = d.runs.filter(x => x.t === 'eq').reduce((n, x) => n + x.text.split(' ').length, 0); const del = d.runs.filter(x => x.t === 'del').reduce((n, x) => n + x.text.split(' ').length, 0);
       return {mode: d.mode, eq, del, bLen: b.length, ms}; }""")
    c.ok(lcs["mode"] == "word" and lcs["eq"] == lcs["bLen"] - 1, f"diff: 5,000-word LCS keeps every surviving word {lcs}")
    c.ok(lcs["ms"] < 4000, f"diff: 5,000 words in {lcs['ms']:.0f} ms")
    para = ev("() => __seoam.Diff.text(Array.from({length: 6100}, (_, i) => 'w' + i + (i % 50 === 49 ? '\\n\\n' : '')).join(' '), 'short').mode")
    c.ok(para == "paragraph", "diff: over 6,000 words falls back to paragraph level")

    # ---------- changes ----------
    ch = ev("""() => __seoam.Changes.parseField('title | Old | New | keyword first\\n- Meta description | a | b | longer\\nwhatever | x | y | z\\nlinks | /old | /services/new | recommended new slug, needs a 301 redirect')""")
    c.ok([x["area"] for x in ch] == ["title", "meta", "body", "links"] and ch[0]["why"] == "keyword first", f"changes: delimiter field parsed {ch}")
    mg2 = ev("""() => __seoam.Changes.merge([{area:'title', before:'', after:'', why:'x'}], {titleTag:'A', metaDescription:'M', markdown:'# H\\n\\n## One'}, {titleTag:'B', metaDescription:'M', markdown:'# H2 new\\n\\n## One\\n\\n## Two'})""")
    c.ok([x["area"] for x in mg2] == ["title", "h1", "headings"] and mg2[0]["before"] == "A", f"changes: page computes title/meta/h1/headings fallback {mg2}")

    # ---------- asset types as data, prompt layers ----------
    tys = ev("() => __seoam.Types.all(null).map(t => [t.id, t.lintProfile, t.builtin, t.fields.length])")
    c.ok(tys == [["landing", "landing", True, 7], ["article", "article", True, 7], ["faq", "faq", True, 7], ["local", "local", True, 0]], f"types: four built-in records {tys}")
    custom = {"assetTypes": [{"id": "case-study", "name": "Case study", "description": "A client result story", "instructions": "Tell the story of one {brand} client result for {keyword}.", "fields": ["titleTag", "metaDescription", "slug", "h1"], "schemaTypes": [], "wordRange": [500, 900], "lintProfile": "none"},
                              {"id": "landing", "name": "Landing page (house)", "instructions": "EDITED landing instructions for {brand}."}],
              "extraCriteria": [{"name": "Brand voice", "description": "Sounds like the founder"}], "writerRules": "House rule one.\nHouse rule two.",
              "reviewPrompt": "Custom review prompt.", "bannedPhrases": ["unlock"]}
    tp = ev("""([s, fx]) => { const T = __seoam.Types; const all = T.all(s); const c = Object.assign({id:'mb', keywords:[], overrides:{writerInstructions:'Mention Glendale twice.', reviewerInstructions:'Be harsh on hype.', ctaText:'Book a call', ctaUrl:'https://monetizebrands.com/contact'}}, fx);
       const cs = all.find(t => t.id === 'case-study'); const land = all.find(t => t.id === 'landing');
       const ctx = {client: c, keyword: 'olymp fight club results', type: 'case-study', typeRec: cs, kwMeta: null, others: [], instructions: 'Use the OLYMP numbers.'};
       const w = __seoam.Prompts.writer(ctx, s); const r = __seoam.Prompts.reviewer(ctx, 'DRAFT', s);
       const lw = __seoam.Prompts.writer(Object.assign({}, ctx, {type:'landing', typeRec: land}), s);
       const lint = __seoam.Lint.run({titleTag:'x', metaDescription:'', slug:'', markdown:'# T\\n\\nBody.'}, {keyword:'olymp fight club results', typeRec: cs, banned: []}).issues.map(i => i.rule);
       return {ids: all.map(t => t.id), landEdited: land.edited, landName: land.name, w, r, lw, lint, unknown: T.get('gone', s).name}; }""", [custom, fx])
    c.ok(tp["ids"] == ["landing", "article", "faq", "local", "case-study"] and tp["landEdited"] and tp["landName"] == "Landing page (house)", "types: edited built-in replaces default; custom appended")
    w = tp["w"]
    c.ok("Asset type: case-study (A client result story)" in w and "Tell the story of one Monetize Brands client result for olymp fight club results." in w, "prompt: custom type instructions with tokens expanded")
    fi, hi, ci = w.find("Fixed rules (always apply):"), w.find("House rules:"), w.find("Custom instructions (the fixed rules above win")
    c.ok(0 < fi < hi < ci, "prompt: fixed rules, then house rules, then custom instructions")
    c.ok("House rule one." in w and "For this client: Mention Glendale twice." in w and "<team_instructions>" in w and "Use the OLYMP numbers." in w, "prompt: house writer rules, client and job instructions included")
    c.ok("[ADD: what is needed]" in w[fi:hi] and "Never emit FAQPage, HowTo, Review or AggregateRating markup" in w[fi:hi], "prompt: fixed guardrails ([ADD] rule, no review markup) in the fixed block")
    c.ok('Book a call' in w and "https://monetizebrands.com/contact" in w, "prompt: client CTA override in brief")
    c.ok("===FIELD:internalLinks===\n(leave empty" in w and "===FIELD:schema===\n[]" in w, "prompt: output format drops fields the custom type does not output")
    r = tp["r"]
    c.ok(r.startswith("Custom review prompt.") and '"extra1": number' in r and "extra1 (Brand voice): Sounds like the founder" in r and "Be harsh on hype." in r, "prompt: house review prompt, extra criterion in schema, client reviewer instructions")
    c.ok("EDITED landing instructions for Monetize Brands." in tp["lw"], "prompt: edited built-in instructions used")
    c.ok(not any(x.startswith("kw-") for x in tp["lint"]) and "meta" in tp["lint"], f"lint: custom type with profile none checks only its own fields {tp['lint']}")
    c.ok(tp["unknown"].endswith("(type deleted)"), "types: unknown type id falls back safely")
    imp = ev("""([fx]) => { const c = Object.assign({id:'mb', keywords:[]}, fx); const sp = {url:'https://monetizebrands.com/service-meta-ads', title:'Meta Ads | MB', h1:'Facebook and Instagram are a creative auction.', headings:[{level:2, text:'How it works'}], text:'Original text with $30.84 CPL.', schemaTypes:['ProfessionalService'], internalLinks:[]};
       const ctx = {client:c, keyword:'meta ads agency los angeles', type:'landing', kwMeta:null, others:[], sourcePage: sp};
       return {i: __seoam.Prompts.improver(ctx, 'PAGE', 'REVIEW', null), rv: __seoam.Prompts.reviewer(Object.assign({}, ctx, {keyword:'(infer)'}), 'PAGE', null, {existingPage:true, inferKeyword:true, auditFindings:'- [high] Thin'}), rs: __seoam.Prompts.reviser(ctx, 'D', 'I', null, {withChanges:true})}; }""", [fx])
    c.ok("Keep the URL slug exactly as it is (/service-meta-ads)" in imp["i"] and "needs a 301 redirect" in imp["i"] and "Preserve every true fact" in imp["i"], "prompt: improve rewrite keeps slug, recommends 301, preserves facts")
    c.ok("<existing_page>" in imp["i"] and "Original text with $30.84 CPL." in imp["i"] and "===FIELD:changes===" in imp["i"], "prompt: existing page facts allowed; changes field requested")
    c.ok("inferredKeyword" in imp["rv"] and "<audit_findings>\n- [high] Thin" in imp["rv"] and "EXISTING live page" in imp["rv"], "prompt: Before review infers keyword and gets the audit findings")
    c.ok("===FIELD:changes===" in imp["rs"] and "keep its URL slug exactly" in imp["rs"], "prompt: improve reviser also returns changes")
    dflt = ev("([fx]) => __seoam.Prompts.writer({client: Object.assign({id:'mb', keywords:[]}, fx), keyword:'k', type:'landing', kwMeta:null, others:[]}, null)", [fx])
    c.ok("Fixed rules (always apply):" in dflt and "Use at least three specific facts from the profile" in dflt and "Custom instructions" not in dflt, "prompt: defaults (no overrides) have no custom block")

    # ---------- URLs ----------
    ids = ev("() => [__seoam.Url.pageId('mb', 'https://monetizebrands.com/'), __seoam.Url.pageId('mb', 'https://monetizebrands.com/services/meta-ads/'), __seoam.Url.pageId('mb', 'https://x.com/' + 'a/'.repeat(100)).length, __seoam.Url.key('https://WWW.MonetizeBrands.com/About/?x=1#y'), __seoam.Url.key('/about', 'https://monetizebrands.com')]")
    c.ok(ids == ["mb--home", "mb--services-meta-ads", 150, "monetizebrands.com/about", "monetizebrands.com/about"], f"url: pageId and match key {ids}")

    # ---------- v1 asset compatibility ----------
    v1 = ev("""() => { const a = {keyword:'meta ads agency los angeles', assetType:'landing', final:{titleTag:'Meta Ads Agency Los Angeles | Free Call | Monetize Brands', metaDescription:'x'.repeat(120), slug:'/services/meta-ads-agency-los-angeles', h1:'Meta Ads Agency Los Angeles', markdown:'# Meta Ads Agency Los Angeles\\n\\nMeta ads agency los angeles text.\\n\\n## A\\n\\nB.', images:[], schema:[]}};
       return __seoam.Lint.run(a.final, {keyword: a.keyword, type: a.assetType, banned: DEFAULT_BANNED, brand: 'Monetize Brands'}).issues.length; }""")
    c.ok(isinstance(v1, int) and v1 > 0, "lint: v1 call shape (type id string) still works")

    # ---------- checklist ----------
    cl = ev("""() => { const it = __seoam.Checklist.items(); const snaps = [{url:'https://x.com/', title:'Home | X', metaDescription:'m', h1:'', h1Count:0, noindex:false, images:[{alt:null}], schemaTypes:['Organization'], source:'paste-html'}, {url:'https://x.com/a', title:'Home | X', metaDescription:'x'.repeat(130), h1:'A', h1Count:1, noindex:true, images:[], schemaTypes:['FAQPage'], source:'paste-html'}];
      const au = __seoam.Checklist.auto(snaps, null); return {n: it.length, sections: Array.from(new Set(it.map(i => i.section))).length, au: Object.fromEntries(Object.entries(au).map(([k, v]) => [k, v.status]))}; }""")
    print(cl)
    c.ok(cl["n"] >= 30 and cl["sections"] >= 8, f"checklist: KB.audit parsed into items {cl['n']}/{cl['sections']}")
    c.ok(list(cl["au"].values()).count("fail") >= 4 and "structured-data-from-snapshots" in cl["au"], f"checklist: noindex, duplicate titles, meta, alt, schema pre-filled from snapshots {cl['au']}")

    c.ok(not errors, f"no console errors / network {errors}")
sys.exit(0 if c.summary() else 1)
