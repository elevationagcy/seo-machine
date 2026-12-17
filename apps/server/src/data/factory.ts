/** Builds the measurement connectors from the config. Missing credentials give null (the sync then reports "not set up"). */
import type pg from "pg";
import type { Config } from "../config.js";
import type { Alerter } from "../alerts.js";
import { GoogleClient, loadServiceAccount } from "./google.js";
import { DataForSeo } from "./dataforseo.js";
import { SafeFetcher } from "./fetcher.js";
import type { DataDeps } from "./sync.js";

export interface DataClients { google: GoogleClient | null; dfs: DataForSeo | null; fetcher: SafeFetcher; googleError?: string }

export function dataClients(cfg: Config, opts: { allowPrivateForTests?: boolean; fetchImpl?: typeof fetch } = {}): DataClients {
  let google: GoogleClient | null = null; let googleError: string | undefined;
  try {
    const key = loadServiceAccount(cfg.data.googleKeyFile ?? undefined);
    if (key) google = new GoogleClient({ key, fetchImpl: opts.fetchImpl, tokenUri: cfg.data.googleTokenUri, apiBase: cfg.data.googleBases });
  } catch (e: any) { googleError = e.message; }
  const dfs = cfg.data.dataforseoLogin && cfg.data.dataforseoPassword
    ? new DataForSeo({ login: cfg.data.dataforseoLogin, password: cfg.data.dataforseoPassword, base: cfg.data.dataforseoBase, fetchImpl: opts.fetchImpl }) : null;
  return { google, dfs, fetcher: new SafeFetcher({ allowPrivateForTests: opts.allowPrivateForTests }), googleError };
}

export function dataDeps(cfg: Config, q: pg.Pool, sys: pg.Pool, c: DataClients, alerter: Alerter | null, extra: Partial<DataDeps> = {}): DataDeps {
  return { cfg, q, sys, google: c.google, dfs: c.dfs, fetcher: c.fetcher, alerter, psiKey: cfg.data.pagespeedKey ?? undefined, ...extra };
}
