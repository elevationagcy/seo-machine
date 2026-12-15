"""Write the real writer/reviewer/reviser/keyword/extract prompts for the fixture to tests/prompts/ for reading."""
import json, pathlib
from common import browser_page, FIXTURE
out = pathlib.Path(__file__).parent / "prompts"; out.mkdir(exist_ok=True)
fx = json.loads(FIXTURE.read_text())
with browser_page() as (page, errors):
    r = page.evaluate("""fx => { const P = __seoam.Prompts; const c = Object.assign({id:'mb', keywords:[]}, fx);
      const kw = {keyword:'marketing agency for contractors los angeles', funnel:'bottom', pattern:'service + audience + city', intent:'Hire an agency', rationale:'Owner niche'};
      const res = {};
      for (const t of ['landing','article','faq','local']) {
        const ctx = {client:c, keyword: kw.keyword, type:t, kwMeta:kw, others:[]};
        res['writer-'+t] = P.writer(ctx, null);
      }
      const ctx = {client:c, keyword: kw.keyword, type:'landing', kwMeta:kw, others:[]};
      res['reviewer-landing'] = P.reviewer(ctx, '===FIELD:titleTag===\\n(draft here)\\n===END===', null);
      res['reviser-landing'] = P.reviser(ctx, '===FIELD:titleTag===\\n(draft here)\\n===END===', '(issues here)', null);
      res['keywords'] = P.keywordSuggest(c, {focus:['services','locations'], seeds:''});
      res['extract'] = P.extract(fx.siteText);
      return res; }""", fx)
    for k, v in r.items():
        (out / f"{k}.txt").write_text(v)
        print(f"{k}: {len(v)} chars")
    assert not errors, errors
