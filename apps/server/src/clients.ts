/** Per-client switches from config/owner.yaml (D-018). */
import type { Config } from "./config.js";

export type ClientStatus = "active" | "dormant";

/** "dormant" clients get no jobs, data pulls or publishing until the owner sets status: active. Unlisted clients are active. */
export function clientStatus(cfg: Config, clientId: string): ClientStatus {
  const list = Array.isArray(cfg.owner?.clients) ? cfg.owner.clients : [];
  const c = list.find((x: any) => x && x.id === clientId);
  return c && String(c.status ?? "active").toLowerCase() === "dormant" ? "dormant" : "active";
}
