/** What every server-rendered page module gets from app.ts. */
import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Config } from "../config.js";
import type { Alerter } from "../alerts.js";
import type { MasterKey } from "../crypto/envelope.js";
import type { DataClients } from "../data/factory.js";
import type { SampleFn } from "@seo/kernel";

export interface PageRouteDeps {
  cfg: Config;
  /** The all-clients pool: budgets, audit, settings. Client data in a request goes through req.db. */
  sys: pg.Pool;
  redis: Redis | null;
  mk: MasterKey;
  alerter: Alerter | null;
  data: DataClients;
  who: (req: FastifyRequest) => { actorType: "user"; actorId: string | null; ip: string };
  /** Tests inject a scripted AI. In production this is undefined and modules build the live sample themselves. */
  sample?: SampleFn | null;
}
