"""Unit tests for the lint regexes, the Markdown renderer (incl. XSS), the delimiter parser,
the snapshot adapter, the client-form round trip and the same-intent signature."""
import json
import sys
from common import browser_page, Checks, FIXTURE

POSITIVE = [  # each must trigger dash / banned / contrast
    ("contrast", "It's not just marketing, it's a system."),
    ("contrast", "This is not about ads; this is about revenue."),
    ("contrast", "We're not only an agency. We're a partner."),
    ("contrast", "Don't just run ads, do the follow-up too."),
    ("contrast", "Don't guess at budgets. Instead measure closed revenue."),
    ("contrast", "We offer not just leads but booked calls."),
    ("contrast", "The work isn't about clicks, it's about customers."),
    ("contrast", "That's not a cost; that's an investment."),
    ("dash", "One team runs it all — ads, search and CRM."),
    ("dash", "We answer fast—usually the same day."),
    ("dash", "Results matter – not reports."),
    ("banned", "We help you unlock growth."),
    ("banned", "A seamless handoff between channels."),
    ("banned", "In today's market, speed wins."),
    ("banned", "Take your marketing to the next level."),
    ("banned", "Our team will delve into your numbers."),
    ("banned", "Whether you're a dentist or a plumber, call us."),
    ("banned", "It’s important to note that results vary."),
]
NEGATIVE = [  # none of these may trigger dash / banned / contrast
    "One team runs ads, search and CRM against a single revenue target.",
    "Most engagements start with the two or three areas losing the most money.",
    "The first call is a free 30-minute review of your numbers.",
    "Pages of 400–500 words can rank well.",
    "We use a well-known, two-step intake process.",
    "Don't worry about the setup; the team handles it.",
    "It's a four-step process: audit, build, deploy, compound.",
    "This is the page for ADU builders in Glendale.",
    "Clients keep ownership of every ad account.",
    "Not every business is a fit, and the founder says so on the first call.",
    "We're based in Glendale and serve the San Fernando Valley.",
    "Landscaping companies need different pages than plumbers.",
    "The team tracks leads to closed revenue each month.",
    "Elevated ceilings are common in Glendale remodels.",
]

c = Checks()
with browser_page() as (page, errors):
    page.wait_for_timeout(300)
    run = lambda js, *a: page.evaluate(js, *a)
    banned = run("() => DEFAULT_BANNED")
    for kind, s in POSITIVE:
        res = run("([s, b]) => __seoam.Lint.textChecks(s, b).map(i => i.rule)", [s, banned])
        c.ok(kind in res, f"positive {kind}: {s!r} -> {res}")
    for s in NEGATIVE:
        res = run("([s, b]) => __seoam.Lint.textChecks(s, b).map(i => i.rule)", [s, banned])
        c.ok(not res, f"negative: {s!r} -> {res}")

    # Markdown renderer
    xss = "# Hi <img src=x onerror=1>\n\n[x](javascript:1) and [y](https://ok.example/a?b=1&c=2) and [z](https://x\" onmouseover=\"1)\n\n<script>alert(1)</script>\n\n**bold** *it* `code <b>`"
    html = run("s => __seoam.MD.render(s)", xss)
    print(html)
    c.ok("<img" not in html and "&lt;img src=x onerror=1&gt;" in html, "md: raw <img onerror> is escaped")
    c.ok("javascript:" not in html.split("href")[0] + "".join(p.split(">")[0] for p in html.split("href")[1:]) and 'href="javascript' not in html, "md: javascript: link not emitted as href")
    c.ok('<a href="https://ok.example/a?b=1&amp;c=2">y</a>' in html, "md: https link emitted")
    c.ok("onmouseover=\"" not in html and "<script>" not in html, "md: no attribute injection, no script tag")
    c.ok("<strong>bold</strong>" in html and "<em>it</em>" in html and "<code>code &lt;b&gt;</code>" in html, "md: bold/italic/code")
    tbl = run("s => __seoam.MD.render(s)", "| A | B |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n  - nested\n\n1. a\n2. b\n\n## H2\n### H3")
    c.ok("<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>" in tbl, "md: table")
    c.ok("<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>" in tbl and "<ol><li>a</li><li>b</li></ol>" in tbl and "<h2>H2</h2>" in tbl and "<h3>H3</h3>" in tbl, "md: lists, nested list, headings")
    c.ok(' class=' not in tbl and ' style=' not in tbl, "md: no classes or inline styles")
    mark = run("s => __seoam.MD.render(s, {highlightAdd:true})", "Call [ADD: phone number] today")
    c.ok("<mark>[ADD: phone number]</mark>" in mark, "md: [ADD] highlighted in preview")

    # delimiter parser round trip
    rt = run("""() => { const a = {titleTag:'T | B', metaDescription:'M', slug:'/services/x', h1:'X', primaryKeyword:'x', secondaryKeywords:['y'],
        internalLinks:[{anchor:'Home', targetUrlOrPageIdea:'https://a.com/'}], images:[{placement:'hero', description:'desc | with pipe', altText:'alt'}],
        schema:[JSON.stringify({'@context':'https://schema.org','@type':'Service',name:'x'},null,2)], schemaNotes:'', markdown:'# X\\n\\nBody.'};
        const p = __seoam.Prompts.parse(__seoam.Prompts.serialize(a)); return {same: JSON.stringify(p.asset) === JSON.stringify(a), complete: p.complete, got: p.asset}; }""")
    c.ok(rt["same"] and rt["complete"], f"delimiter format round-trips {'' if rt['same'] else rt['got']}")
    trunc = run("() => __seoam.Prompts.parse('===FIELD:titleTag===\\nT\\n===FIELD:markdown===\\n# X\\n\\nHalf a sen')")
    c.ok(not trunc["complete"] and trunc["asset"]["markdown"].startswith("# X"), "parser: missing ===END=== reported as incomplete")
    sch = run("() => __seoam.Prompts.parse('===FIELD:schema===\\n```json\\n[{\"@type\":\"A\"},{\"@type\":\"B\"}]\\n```\\n===FIELD:markdown===\\n# X\\n===END===').asset.schema.length")
    c.ok(sch == 2, "parser: fenced JSON array of schema blocks")

    # snapshot adapter shapes
    shapes = run("""() => { const ad = __seoam.store.adaptSnapshot;
      return [ ad([{id:'a', data:{name:'A'}}]), ad({docs:[{id:'b', data:()=>({name:'B'})}]}), ad([{id:'c', name:'C'}]), ad({docs:[{ref:{id:'d'}, data:()=>({name:'D'})}]}), ad({e:{name:'E'}}) ]
        .map(r => r.map(d => d.id + ':' + d.data.name).join(',')); }""")
    c.ok(shapes == ["a:A", "b:B", "c:C", "d:D", "e:E"], f"snapshot adapter tolerates shapes {shapes}")

    # client form lossless round trip with the fixture
    fx = json.loads(FIXTURE.read_text())
    out = run("""fx => { const F = __seoam.ClientForm; const fields = window.CLIENT_FIELDS_FOR_TEST;
      const res = {}; for (const f of fields) { res[f.key] = F.parse(f, F.format(f, fx[f.key]), fx[f.key]); } return res; }""".replace("window.CLIENT_FIELDS_FOR_TEST", "CLIENT_FIELDS"), fx)
    for k in ("existingPages", "competitors", "services", "audience", "founders", "proofPoints"):
        c.ok(out[k] == fx[k], f"client form: {k} round-trips through the editor format (incl. extra keys)")
    edited = run("""fx => { const f = CLIENT_FIELDS.find(x => x.key==='existingPages'); const F = __seoam.ClientForm;
      const t = F.format(f, fx.existingPages).replace('About Us | Monetize Brands', 'About Monetize Brands'); return F.parse(f, t, fx.existingPages).find(p => p.url.endsWith('/about')); }""", fx)
    c.ok(edited["title"] == "About Monetize Brands" and edited["h1"] == "A small senior team that does the work." and "purpose" in edited, "client form: editing a page title keeps its h1 and purpose")

    # same-intent signature
    sig = run("""() => { const s = __seoam.Lint.intentSignature, areas = ['Los Angeles','Glendale','San Fernando Valley'];
      return [s('seo agency glendale', areas), s('best seo agency in glendale', areas), s('seo agency near me', areas), s('seo agency los angeles', areas), s('meta ads agency glendale', areas)]; }""")
    c.ok(sig[0] == sig[1] == sig[2] == sig[3] and sig[4] != sig[0], f"same-intent signature {sig}")

    # distinctness
    d = run("""() => { const t = (k) => '# ' + k + '\\n\\n' + k + ' from Acme helps owners in town. The team audits the journey, builds what is missing and deploys channels together every week for clients who sell high ticket services.';
      const a = __seoam.Lint.distinctness(t('seo agency glendale'), 'seo agency glendale', [{id:'x', keyword:'ppc agency pasadena', markdown:t('ppc agency pasadena')}], 'Acme');
      const b = __seoam.Lint.distinctness('# Totally different\\n\\nWater heaters fail in winter because sediment builds up at the bottom of the tank over years.', 'water heater', [{id:'x', keyword:'ppc', markdown:t('ppc agency pasadena')}], 'Acme');
      return [a.score, b.score]; }""")
    c.ok(d[0] >= 0.9 and d[1] == 0, f"distinctness: city/service swap scores {d[0]}, unrelated text {d[1]}")
    c.ok(not errors, f"no console errors {errors}")
sys.exit(0 if c.summary() else 1)
