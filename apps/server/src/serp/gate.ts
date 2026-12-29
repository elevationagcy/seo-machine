/** Intent and cannibalisation gate (build prompt 8.4). Stub: filled in by the Phase 3 build (docs/PHASE-3-SPEC.md, part B). */
import type pg from "pg";
import type { Config } from "../config.js";

export interface GateResult { ok: boolean; code?: string; message?: string; evidence?: unknown }

/** Called by POST /api/jobs before a live job is created. */
export async function checkJobGate(_q: pg.Pool, _sys: pg.Pool, _cfg: Config, _spec: any): Promise<GateResult> {
  return { ok: true };
}
