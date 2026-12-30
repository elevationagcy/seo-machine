/**
 * `cli.js publish-check <client>`: is this client's site ready to be published to? It reads the
 * settings, opens the client's own credential and lets the connector look, without changing
 * anything on the site. Everything printed is plain words; the credential never is.
 */
import type pg from "pg";
import { clientStatus } from "./clients.js";
import type { Config } from "./config.js";
import { getDomain } from "./data/domains.js";
import { adapterProblems, getPublishSettings, reach, PublishRefused, type PublishDeps } from "./publish/settings.js";

/** `deps` throws when the connector module isn't there. Returns true when nothing has to be fixed. */
export async function publishCheck(cfg: Config, q: pg.Pool, clientId: string, deps: () => Promise<PublishDeps>, print: (line: string) => void): Promise<boolean> {
  if (!(await q.query("SELECT 1 FROM clients WHERE id = $1", [clientId])).rowCount) { print(`There is no client "${clientId}".`); return false; }
  const settings = await getPublishSettings(q, cfg, clientId); const a = settings.adapter;
  const domain = (await getDomain(q, cfg, clientId))?.domain ?? null;
  print(`Publishing check for ${clientId} (${domain ?? "no domain"}). Nothing on the site is changed.`);
  for (const [k, v] of [["Website", a.siteOrigin], ["GitHub repository", a.repo], ["Live branch", a.productionBranch], ["Netlify project", a.netlifySiteName], ["Template page", a.templatePage], ["Redirects file", a.redirectsFile]]) print(`  ${`${k}:`.padEnd(20)}${v ?? "(missing)"}`);
  const fix: string[] = [];
  if (clientStatus(cfg, clientId) !== "active") fix.push("This client is dormant. Set its status to active in config/owner.yaml.");
  const problems = adapterProblems(settings, domain); fix.push(...problems);
  let d: PublishDeps | null = null;
  try { d = await deps(); }
  catch (e: any) { fix.push(e?.code === "ERR_MODULE_NOT_FOUND" ? "The part of the machine that talks to GitHub and Netlify isn't installed on this server yet, so the connection itself couldn't be tested." : `The part of the machine that talks to GitHub and Netlify couldn't be loaded: ${String(e?.message ?? e).slice(0, 300)}`); }
  if (d) {
    if (!a.platform || a.platform === "none" || !a.repo) print("The connection itself wasn't tested: the settings above have to be complete first.");
    else {
      try { const r = await reach(d, q, clientId, a); fix.push(...await r.connector.check(r.ctx)); } // reach() takes the credential out of every error
      catch (e: any) { fix.push(e instanceof PublishRefused ? e.message : `The site's platform couldn't be checked: ${String(e?.message ?? e).slice(0, 500)}`); }
    }
  }
  const all = Array.from(new Set(fix));
  if (!all.length) { print("\nAll good: the settings are complete and the token works."); return true; }
  print(`\nTo fix (${all.length}):`); for (const f of all) print(`  - ${f}`);
  return false;
}
