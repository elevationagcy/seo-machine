/**
 * Alerts to the owner by Telegram and email. They don't depend on any agent or on the web app
 * being open. Types (build prompt section 4): job failures, budget hits, circuit-breaker
 * trips, publish mismatches, connector or token failures, missed heartbeat (the last one is
 * sent by Healthchecks.io itself when the scheduler stops pinging).
 *
 * APIs used:
 *   Telegram Bot API sendMessage: https://core.telegram.org/bots/api#sendmessage
 *   Resend send email:            https://resend.com/docs/api-reference/emails/send-email
 *   or any SMTP server (Nodemailer): https://nodemailer.com/smtp/
 * Each alert has a dedupe key: the same problem isn't re-sent within its quiet period.
 * Credentials come only from the environment and are never written to logs.
 */
import nodemailer from "nodemailer";
import type pg from "pg";
import type { Config } from "./config.js";
import { audit } from "./repo/audit.js";

export type AlertType = "job_failed" | "budget" | "circuit_breaker" | "publish_mismatch" | "connector" | "backup" | "heartbeat" | "test";
export interface AlertResult { sent: boolean; skipped?: "duplicate"; channels: Record<string, string> }

export class Alerter {
  constructor(private cfg: Config, private sys: pg.Pool, private fetchImpl: typeof fetch = fetch) {}

  configured(): { telegram: boolean; email: boolean } {
    const a = this.cfg.alerts;
    return { telegram: !!(a.telegramToken && a.telegramChatId), email: !!((a.resendKey || a.smtpUrl) && a.emailTo && a.emailFrom) };
  }

  /**
   * Send unless the same dedupeKey was sent within quietHours. Never throws: a broken alert
   * channel must not break the job or task that raised the alert.
   */
  async send(type: AlertType, title: string, body: string, opts: { dedupeKey?: string; quietHours?: number } = {}): Promise<AlertResult> {
    const key = opts.dedupeKey ?? `${type}:${title}`;
    const quiet = opts.quietHours ?? 6;
    try {
      const claim = await this.sys.query(
        `INSERT INTO alerts_sent (dedupe_key, type, title) VALUES ($1, $2, $3)
         ON CONFLICT (dedupe_key) DO UPDATE SET sent_at = now(), title = EXCLUDED.title
           WHERE alerts_sent.sent_at < now() - ($4 || ' hours')::interval
         RETURNING dedupe_key`, [key, type, title.slice(0, 300), String(quiet)]);
      if (!claim.rowCount) return { sent: false, skipped: "duplicate", channels: {} };
    } catch (e) {
      console.warn("[alerts] couldn't record the alert, sending anyway:", (e as Error).message);
    }
    const text = `[SEO Machine] ${title}\n\n${body}`.slice(0, 3900);
    const channels: Record<string, string> = {};
    const c = this.configured();
    if (c.telegram) channels.telegram = await this.telegram(text).then(() => "ok", (e) => "failed: " + String(e?.message ?? e).slice(0, 200));
    else channels.telegram = "not configured";
    if (c.email) channels.email = await this.email(`[SEO Machine] ${title}`, text).then(() => "ok", (e) => "failed: " + String(e?.message ?? e).slice(0, 200));
    else channels.email = "not configured";
    const sent = Object.values(channels).includes("ok");
    await this.sys.query("UPDATE alerts_sent SET channels = $2 WHERE dedupe_key = $1", [key, channels]).catch(() => {});
    await audit(this.sys, { actorType: "system", action: "alert." + type, reason: title.slice(0, 200), outputs: channels }).catch(() => {});
    if (!sent) console.warn(`[alerts] "${title}" was not delivered: ${JSON.stringify(channels)}`);
    return { sent, channels };
  }

  private async telegram(text: string): Promise<void> {
    const a = this.cfg.alerts;
    const base = (a.telegramBase ?? "https://api.telegram.org").replace(/\/+$/, "");
    const r = await this.fetchImpl(`${base}/bot${a.telegramToken}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: a.telegramChatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(`Telegram HTTP ${r.status}${j.description ? ": " + j.description : ""}`);
  }

  private async email(subject: string, text: string): Promise<void> {
    const a = this.cfg.alerts;
    if (a.resendKey) {
      const base = (a.resendBase ?? "https://api.resend.com").replace(/\/+$/, "");
      const r = await this.fetchImpl(`${base}/emails`, {
        method: "POST", headers: { Authorization: `Bearer ${a.resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: a.emailFrom, to: [a.emailTo], subject, text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) { const j: any = await r.json().catch(() => ({})); throw new Error(`Resend HTTP ${r.status}${j.message ? ": " + j.message : ""}`); }
      return;
    }
    const t = nodemailer.createTransport(a.smtpUrl!);
    await t.sendMail({ from: a.emailFrom!, to: a.emailTo!, subject, text });
  }
}
