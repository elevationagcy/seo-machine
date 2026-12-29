/** Live-SERP brief and job context (build prompt 8.3, 8.1). Stub: filled in by the Phase 3 build (docs/PHASE-3-SPEC.md, part B). */
import type pg from "pg";
import type { JobContext } from "@seo/kernel";
import type { Config } from "../config.js";

export interface BriefDeps { cfg: Config; q: pg.Pool; sys: pg.Pool; log?: (m: string) => void }

/** Called by run-job before the kernel is created for a live job. Must never throw: a failure returns {} and is logged. */
export async function prepareJobContext(_d: BriefDeps, _job: { clientId: string; keyword?: string | null; assetType?: string | null; mode?: string | null }): Promise<JobContext> {
  return {};
}
