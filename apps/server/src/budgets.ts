/**
 * LLM budgets (build prompt section 5): monthly total, per client per month, per job.
 * Starting values come from config/owner.yaml (seeded once); the owner changes them on the
 * Account page, and every change is audit-logged.
 *
 * - Checked before every live model call and before a job starts. Reaching a budget
 *   **pauses** the job and the queue (it doesn't fail them); Resume works once the budget is
 *   raised or a new month starts.
 * - An alert at 80% and at 100% of each budget, once per budget per month.
 * - Months follow the owner's time zone (America/Los_Angeles by default).
 * - Mock jobs cost nothing and are never limited.
 *
 * A single call can take spend slightly past a limit (the check is before the call; the
 * cost is known only after it). With the per-job budget of $1.50 and calls of a few cents,
 * the overshoot is at most one call.
 */
import type pg from "pg";
import type { Alerter } from "./alerts.js";

export interface Budgets { llmTotalMonthUsd: number; llmPerClientMonthUsd: number; llmPerJobUsd: number; dataTotalMonthUsd: number; dataPerClientMonthUsd: number }
export const DEFAULT_BUDGETS: Budgets = { llmTotalMonthUsd: 150, llmPerClientMonthUsd: 50, llmPerJobUsd: 1.5, dataTotalMonthUsd: 150, dataPerClientMonthUsd: 50 };
export interface BudgetCheck { ok: boolean; which?: "total" | "client" | "job"; message: string }

const TZ = "America/Los_Angeles";
const MONTH_START = `(date_trunc('month', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')`;

export async function getBudgets(sys: pg.Pool): Promise<Budgets> {
  const r = await sys.query("SELECT data FROM settings WHERE id = 'budgets'");
  const d = r.rows[0]?.data ?? {};
  const num = (v: unknown, dflt: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : dflt);
  return {
    llmTotalMonthUsd: num(d.llmTotalMonthUsd, DEFAULT_BUDGETS.llmTotalMonthUsd), llmPerClientMonthUsd: num(d.llmPerClientMonthUsd, DEFAULT_BUDGETS.llmPerClientMonthUsd), llmPerJobUsd: num(d.llmPerJobUsd, DEFAULT_BUDGETS.llmPerJobUsd),
    dataTotalMonthUsd: num(d.dataTotalMonthUsd, DEFAULT_BUDGETS.dataTotalMonthUsd), dataPerClientMonthUsd: num(d.dataPerClientMonthUsd, DEFAULT_BUDGETS.dataPerClientMonthUsd),
  };
}

export async function setBudgets(sys: pg.Pool, b: Budgets): Promise<void> {
  await sys.query("INSERT INTO settings (id, data) VALUES ('budgets', $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version = settings.version + 1, updated_at = now()", [b]);
}

export async function monthSpend(sys: pg.Pool, clientId?: string | null): Promise<number> {
  const r = clientId
    ? await sys.query(`SELECT coalesce(sum(cost_usd), 0)::float AS s FROM llm_calls WHERE created_at >= ${MONTH_START} AND client_id = $1`, [clientId])
    : await sys.query(`SELECT coalesce(sum(cost_usd), 0)::float AS s FROM llm_calls WHERE created_at >= ${MONTH_START}`);
  return Number(r.rows[0].s);
}

export async function jobSpend(sys: pg.Pool, jobId: string): Promise<number> {
  const r = await sys.query("SELECT cost_usd::float AS c FROM jobs WHERE id = $1", [jobId]);
  return Number(r.rows[0]?.c ?? 0);
}

const usd = (n: number) => "$" + n.toFixed(2);

export async function checkBudget(sys: pg.Pool, clientId: string | null, jobId?: string | null): Promise<BudgetCheck> {
  const b = await getBudgets(sys);
  const total = await monthSpend(sys);
  if (total >= b.llmTotalMonthUsd) return { ok: false, which: "total", message: `Paused: the monthly AI budget of ${usd(b.llmTotalMonthUsd)} is reached (${usd(total)} spent this month). Raise it on the Account page, or wait for next month.` };
  if (clientId) {
    const c = await monthSpend(sys, clientId);
    if (c >= b.llmPerClientMonthUsd) return { ok: false, which: "client", message: `Paused: this client's monthly AI budget of ${usd(b.llmPerClientMonthUsd)} is reached (${usd(c)} spent this month). Raise it on the Account page, or wait for next month.` };
  }
  if (jobId) {
    const j = await jobSpend(sys, jobId);
    if (j >= b.llmPerJobUsd) return { ok: false, which: "job", message: `Paused: this job reached the per-job budget of ${usd(b.llmPerJobUsd)} (${usd(j)} spent). Raise the per-job budget on the Account page and press Resume, or remove the job.` };
  }
  return { ok: true, message: "" };
}

/** Month-to-date, projected month end, and per-client spend for the Account page. */
export async function budgetSummary(sys: pg.Pool): Promise<{ budgets: Budgets; total: number; projected: number; perClient: Array<{ clientId: string; spent: number }>; dayOfMonth: number; daysInMonth: number; dataTotal: number }> {
  const budgets = await getBudgets(sys);
  const total = await monthSpend(sys);
  const r = await sys.query(`SELECT client_id, coalesce(sum(cost_usd), 0)::float AS s FROM llm_calls WHERE created_at >= ${MONTH_START} AND client_id IS NOT NULL GROUP BY client_id ORDER BY s DESC`);
  const d = await sys.query(`SELECT extract(day from now() AT TIME ZONE '${TZ}')::int AS day,
      extract(day from (date_trunc('month', now() AT TIME ZONE '${TZ}') + interval '1 month - 1 day'))::int AS days,
      extract(epoch from (now() - ${MONTH_START}))::float AS elapsed`);
  const { day, days, elapsed } = d.rows[0];
  const elapsedDays = Math.max(elapsed / 86400, 1); // avoid wild projections on day 1
  const dataTotal = await dataMonthSpend(sys);
  return { budgets, total, dataTotal, projected: (total / elapsedDays) * days, perClient: r.rows.map((x) => ({ clientId: x.client_id, spent: Number(x.s) })), dayOfMonth: day, daysInMonth: days };
}

/** Called after each recorded call: 80% and 100% alerts, once per budget per month. */
export async function budgetAlerts(sys: pg.Pool, alerter: Alerter | null, clientId: string | null): Promise<void> {
  if (!alerter) return;
  const b = await getBudgets(sys);
  const month = (await sys.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS m`)).rows[0].m;
  const check = async (scope: string, spent: number, cap: number, label: string) => {
    if (cap <= 0) return;
    for (const pct of [100, 80]) {
      if (spent >= cap * pct / 100) {
        await alerter.send("budget", `${label}: ${pct === 100 ? "budget reached, jobs paused" : "80% of budget used"}`,
          `${usd(spent)} of ${usd(cap)} spent this month (${Math.round((spent / cap) * 100)}%).${pct === 100 ? " Jobs that need AI are paused until the budget is raised on the Account page or the month ends." : ""}`,
          { dedupeKey: `budget${pct}:${scope}:${month}`, quietHours: 24 * 40 });
        break;
      }
    }
  };
  await check("total", await monthSpend(sys), b.llmTotalMonthUsd, "Monthly AI budget");
  if (clientId) await check(`client:${clientId}`, await monthSpend(sys, clientId), b.llmPerClientMonthUsd, `AI budget for ${clientId}`);
}

/**
 * Wraps a sample function so every live call is checked against the budgets first.
 * `state.hit` holds the message of the budget that stopped the job, for the pause reason.
 */
export function withBudget<T extends ((...a: any[]) => Promise<any>) & { json: (...a: any[]) => Promise<any> }>(sample: T, sys: pg.Pool, clientId: string | null, jobId: string | null, state: { hit: string | null }): T {
  const guard = async () => {
    const c = await checkBudget(sys, clientId, jobId);
    if (!c.ok) { state.hit = c.message; throw { code: "budget_reached", message: c.message }; }
  };
  const g: any = async (i: any, o: any) => { await guard(); return sample(i, o); };
  g.json = async (i: any, o: any) => { await guard(); return sample.json(i, o); };
  return g as T;
}

/* ---- paid data APIs (DataForSEO): build prompt 6.2, $150/month total plus per-domain caps ---- */
export async function dataMonthSpend(sys: pg.Pool, clientId?: string | null): Promise<number> {
  const r = clientId
    ? await sys.query(`SELECT coalesce(sum(cost_usd), 0)::float AS s FROM data_costs WHERE created_at >= ${MONTH_START} AND client_id = $1`, [clientId])
    : await sys.query(`SELECT coalesce(sum(cost_usd), 0)::float AS s FROM data_costs WHERE created_at >= ${MONTH_START}`);
  return Number(r.rows[0].s);
}

/** Checked before every paid data call; `estimate` is the call's known price. Reaching a cap pauses that data work. */
export async function checkDataBudget(sys: pg.Pool, clientId: string | null, estimate = 0): Promise<BudgetCheck> {
  const b = await getBudgets(sys);
  const total = await dataMonthSpend(sys);
  if (total + estimate > b.dataTotalMonthUsd) return { ok: false, which: "total", message: `Paused: the monthly data budget of ${usd(b.dataTotalMonthUsd)} would be passed (${usd(total)} spent this month). Raise it on the Account page, or wait for next month.` };
  if (clientId) {
    const c = await dataMonthSpend(sys, clientId);
    if (c + estimate > b.dataPerClientMonthUsd) return { ok: false, which: "client", message: `Paused: this domain's monthly data budget of ${usd(b.dataPerClientMonthUsd)} would be passed (${usd(c)} spent this month).` };
  }
  return { ok: true, message: "" };
}

export async function recordDataCost(sys: pg.Pool, provider: string, clientId: string | null, endpoint: string, costUsd: number): Promise<void> {
  if (!(costUsd > 0)) return;
  await sys.query("INSERT INTO data_costs (provider, client_id, endpoint, cost_usd) VALUES ($1, $2, $3, $4)", [provider, clientId, endpoint, costUsd]);
}
