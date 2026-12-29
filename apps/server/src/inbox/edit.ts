/**
 * "Approve with edits": the owner changes the text of an asset in the inbox (docs/PHASE-3-SPEC.md C.3).
 *
 * What an edit does to the asset follows the machine's own rule for hand edits (v2 relint(),
 * legacy 80-app.js:800) plus a history entry:
 *   - `final` gets the new text and `edited` becomes true. `edited` makes the pipeline review the
 *     text afresh on the next review round instead of reusing the old review (70-pipeline.js:276).
 *   - the automatic checks and the distinctness check against the client's own assets run again.
 *   - an "owner edit" entry is appended to `history`, with the new checks and no scores, because
 *     nobody reviewed the new text. `bestRound` and `after` keep pointing at the last real review.
 *   - the machine's own "fact-checked" and "approved" ticks are cleared.
 */
import { createKernel } from "@seo/kernel";
import type pg from "pg";
import { putDocTx } from "../repo/docs.js";
import { keptReview, OWNER_EDIT } from "./sync.js";

export class EditError extends Error {}

type Form = Record<string, unknown>;
const TEXT_FIELDS = ["titleTag", "metaDescription", "slug", "h1", "schemaNotes", "markdown"] as const;
export const IMAGE_PARTS = ["placement", "description", "altText"] as const;
export const LINK_PARTS = ["anchor", "targetUrlOrPageIdea"] as const;
const ROWS = { img: ["images", IMAGE_PARTS], link: ["internalLinks", LINK_PARTS] } as const;
const MULTILINE = new Set(["schemaNotes", "markdown"]);

const s = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
/** Browsers send CRLF line breaks; Postgres JSON can't hold NUL. */
const clean = (v: unknown) => s(Array.isArray(v) ? v[0] : v).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const asObj = (v: unknown): Record<string, unknown> => (isObj(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const schemaText = (b: unknown) => (typeof b === "string" ? b : JSON.stringify(b, null, 2));

/** The values the edit form shows, by input name. */
export function formValues(final: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of TEXT_FIELDS) out[f] = clean(final?.[f]);
  out.secondaryKeywords = clean(list(final?.secondaryKeywords).map(s).join("\n"));
  for (const [key, [field, parts]] of Object.entries(ROWS)) {
    const rows = list(final?.[field]);
    for (let i = 0; i <= rows.length; i++) for (const p of parts) out[`${key}${i}_${p}`] = clean(asObj(rows[i])[p]); // one empty row at the end, to add one
  }
  list(final?.schema).forEach((b, i) => { out[`schema${i}`] = clean(schemaText(b)); });
  return out;
}

/**
 * The content after an edit. Only a field whose text differs from what the form showed is
 * changed; everything else, including fields the form doesn't show, stays byte for byte, so
 * saving without a change leaves the content hash alone.
 */
export function applyForm(final: any, form: Form, opts: { keepSlug: boolean }): { final: any; changed: string[] } {
  const next = JSON.parse(JSON.stringify(final)); const was = formValues(final); const changed: string[] = [];
  const get = (k: string) => (k in form ? clean(form[k]) : was[k] ?? "");
  const differs = (k: string) => get(k) !== (was[k] ?? "");
  for (const f of TEXT_FIELDS) {
    if (!differs(f) || (f === "slug" && opts.keepSlug)) continue;
    next[f] = MULTILINE.has(f) ? get(f) : get(f).replace(/\s*\n\s*/g, " ").trim(); changed.push(f);
  }
  if (!String(next.markdown ?? "").trim()) throw new EditError("The page text can't be empty.");
  if (differs("secondaryKeywords")) { next.secondaryKeywords = get("secondaryKeywords").split("\n").map((x) => x.trim()).filter(Boolean); changed.push("secondaryKeywords"); }
  for (const [key, [field, parts]] of Object.entries(ROWS)) {
    const rows = list(final?.[field]); let touched = false; const out: unknown[] = [];
    for (let i = 0; i <= rows.length; i++) {
      const names = parts.map((p) => `${key}${i}_${p}`);
      if (!names.some(differs)) { if (i < rows.length) out.push(rows[i]); continue; }
      touched = true;
      const vals = names.map((k) => get(k).replace(/\s*\n\s*/g, " ").trim());
      if (vals.every((v) => !v)) continue; // every box emptied: the row is removed
      out.push({ ...asObj(rows[i]), ...Object.fromEntries(parts.map((p, j) => [p, vals[j]])) });
    }
    if (touched) { next[field] = out; changed.push(field); }
  }
  const blocks = list(final?.schema);
  if (blocks.some((_, i) => differs(`schema${i}`))) {
    next.schema = blocks.flatMap((b, i) => {
      if (!differs(`schema${i}`)) return [b];
      const t = get(`schema${i}`).trim();
      if (!t) return []; // emptied: the block is removed
      try { return [JSON.stringify(JSON.parse(t), null, 2)]; } catch (e: any) { throw new EditError(`Schema block ${i + 1} isn't valid JSON (${String(e?.message ?? e).slice(0, 120)}). Nothing was saved.`); }
    });
    changed.push("schema");
  }
  return { final: next, changed };
}

/** Run the automatic checks on `final` the way the pipeline does (70-pipeline.js scoreVersion), minus everything that needs a review. */
export function recheck(asset: any, final: any, world: { client: any; settings: any; others: any[] }): { lint: any[]; placeholders: string[]; similarity: any; words: number; changes?: any } {
  const K = createKernel(); // own instance: no store, no AI
  const brand = String(world.client?.name ?? "");
  const improve = asset?.kind === "improve" && isObj(asset?.original);
  const l = K.Lint.run(final, { keyword: asset.keyword, type: asset.assetType, typeRec: K.Types.get(asset.assetType, world.settings ?? {}), banned: K.Prompts.banList(world.client ?? {}, world.settings ?? {}), brand, keepSlug: improve });
  const same = world.others.filter((a) => a && a.assetType === asset.assetType && isObj(a.final)).map((a) => ({ id: a.id, keyword: a.keyword, markdown: s((a.final as any).markdown) }));
  const similarity = K.Lint.distinctness(s(final.markdown), s(asset.keyword), same, brand);
  if (similarity.score >= 0.35) l.issues.push({ rule: "distinct", severity: "high", criterion: "seo", message: `Reads like a variant of "${similarity.keyword}" (5-word shingle similarity ${similarity.score.toFixed(2)}). Rewrite shared passages around what is specific to this keyword.`, quote: "" });
  const out: any = { lint: l.issues, placeholders: l.placeholders, similarity, words: l.words };
  if (improve) out.changes = K.Changes.merge(list(asset.changes).filter((c: any) => c && !c.computed), K.Extract.asAsset(asset.original), final);
  return out;
}

/**
 * Store an edit as the asset's new kept content, through putDoc like the pipeline does. Runs
 * inside the caller's transaction, which has already locked the asset row and checked its hash.
 */
export async function storeOwnerEdit(c: pg.PoolClient, clientId: string, assetId: string, asset: any, edit: { final: any; changed: string[] }, userId: string): Promise<any> {
  const client = (await c.query("SELECT data FROM clients WHERE id = $1", [clientId])).rows[0]?.data ?? {};
  const settings = (await c.query("SELECT data FROM settings WHERE id = 'house'")).rows[0]?.data ?? {};
  const others = (await c.query("SELECT id, data FROM assets WHERE client_id = $1 AND id <> $2 AND asset_type = $3", [clientId, assetId, String(asset.assetType ?? "")])).rows.map((r) => ({ ...r.data, id: r.id }));
  const chk = recheck(asset, edit.final, { client, settings, others });
  const now = new Date().toISOString();
  const history = list(asset.history).slice();
  // Without a bestRound, readers fall back to the last entry; pin the last real review before adding one that isn't.
  const kept = keptReview(asset); const bestRound = kept ? history.indexOf(kept) : asset.bestRound;
  history.push({
    round: asset.rounds ?? 0, kind: OWNER_EDIT, at: now, by: userId, reviewed: false, changedFields: edit.changed,
    scores: {}, overall: null, modelOverall: null, caps: [], issues: [], inventedClaims: [], missingFacts: [], clientFactsUsed: [],
    verdict: "Edited by the owner in the Approval Inbox. The automatic checks ran again; the text was not reviewed or scored.",
    lintIssues: chk.lint.filter((i) => i.severity !== "info"), similarity: chk.similarity, words: chk.words,
  });
  const next: any = {
    ...asset, final: edit.final, edited: true, history, updatedAt: now,
    lint: chk.lint, placeholders: chk.placeholders, similarity: chk.similarity, factChecked: false, approved: false,
    ...(bestRound === undefined ? {} : { bestRound }), ...(chk.changes ? { changes: chk.changes } : {}),
    ...(chk.similarity.score >= 0.5 ? { status: "too similar" } : {}),
  };
  return (await putDocTx(c, "assets", assetId, next)).data;
}
