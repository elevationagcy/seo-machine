/** YMYL jobs (build prompt 8.1) always score with v2: the kernel's YMYL rules are written for it, and v3 refuses them. */
import type { JobContext } from "@seo/kernel";
import type { ScoringMethod } from "../repo/docs.js";

export function forceV2ForYmyl(scoring: ScoringMethod, ctx?: JobContext | null): ScoringMethod {
  return ctx?.ymyl === true ? "v2" : scoring;
}
