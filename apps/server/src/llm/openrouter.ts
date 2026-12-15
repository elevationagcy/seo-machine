/**
 * OpenRouter client that implements the v2 "sample" capability contract, so the v2 AI
 * wrapper and pipeline run on it unchanged:
 *   sample(input, opts) -> { text, truncated }      input: string | [{role, content}]
 *   sample.json(input, opts) -> parsed JSON value
 *   opts: { modelTier, signal, onText({text, delta}), cache }
 *
 * API behaviour relied on, checked against the official docs on 2026-12-15:
 * - Chat Completions endpoint and request shape:
 *   https://openrouter.ai/docs/api/reference/overview
 * - Usage (tokens and `cost`) is always returned; when streaming, exactly once in the final
 *   chunk. `usage: {include: true}` is deprecated and has no effect:
 *   https://openrouter.ai/docs/cookbook/administration/usage-accounting
 *   https://openrouter.ai/docs/api/reference
 * - finish_reason "length" means the output limit was hit (possibly all spent on reasoning,
 *   leaving empty content); mid-stream errors arrive as a chunk with `error` and
 *   finish_reason "error" under HTTP 200; 429/503 may carry Retry-After; 402 means credits:
 *   https://openrouter.ai/docs/api/reference/errors-and-debugging
 *   https://openrouter.ai/docs/api-reference/errors
 * - `reasoning: { effort }` controls thinking and shares the max_tokens budget:
 *   https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
 *
 * Policy (build prompt, section 5): retry only on 429 or 5xx, with backoff, at most 3 times;
 * never loop. Identical calls are cached (default 5 minutes) unless opts.cache === false.
 */
import { createHash } from "node:crypto";
import type { Role } from "../config.js";

export interface CallRecord {
  role: Role; model: string; mock: boolean; status: "ok" | "error" | "cancelled" | "cache_hit";
  errorCode?: string; finishReason?: string; truncated: boolean;
  inputTokens: number; outputTokens: number; cachedTokens: number; reasoningTokens: number;
  costUsd: number; latencyMs: number; attempt: number; promptSha256: string;
  prompt: unknown; output: string;
}

export interface CallCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface OpenRouterOptions {
  apiKey: string;
  models: Record<Role, string>;
  maxTokens: Record<Role, number>;
  reasoningEffort: "low" | "medium" | "high" | null;
  maxRetries?: number;
  cacheTtlSeconds?: number;
  cache?: CallCache | null;
  onCall?: (r: CallRecord) => void | Promise<void>;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  appTitle?: string;
  appUrl?: string;
}

type Msg = { role: "user" | "assistant"; content: string };
type SampleError = { code: string; message: string; text?: string; retryAfterMs?: number; retryable?: boolean };

// The opening words of each v2 prompt (legacy/artifact/src/50-prompts.js); used only to bill
// the call to the right role and model. Writer and improver are both "writer".
const REVISER_OPENING = "You are a senior SEO copywriter at a local-marketing agency revising one ";

export function inferRole(input: string | Msg[], opts: any, isJson: boolean): Role {
  if (opts && typeof opts.__role === "string") return opts.__role as Role;
  const tier = opts?.modelTier;
  if (tier === "default" || tier === "quick") return "support";
  if (isJson) return "reviewer";
  const first = typeof input === "string" ? input : (input.find((m) => m.role === "user")?.content ?? "");
  return first.startsWith(REVISER_OPENING) ? "reviser" : "writer";
}

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej({ code: "cancelled", message: "Stopped" }); }, { once: true });
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Tolerant JSON read, same order as the platform's sample.json: whole reply, fenced block, first {/[ to last }/]. */
export function parseJsonReply(text: string): unknown {
  const t = String(text ?? "").trim();
  try { return JSON.parse(t); } catch { /* next */ }
  const fence = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(t);
  if (fence) { try { return JSON.parse(fence[1].trim()); } catch { /* next */ } }
  const a = t.search(/[[{]/);
  const b = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
  throw { code: "invalid_json", message: "the reply held no parseable JSON value", text } as SampleError;
}

function errorFromStatus(status: number, body: any, retryAfter: string | null): SampleError {
  const msg = String(body?.error?.message ?? body?.message ?? `HTTP ${status}`);
  const retryAfterMs = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Math.min(60_000, Number(retryAfter) * 1000) : undefined;
  if (status === 429) return { code: "rate_limited", message: "Rate limited by OpenRouter: " + msg, retryable: true, retryAfterMs };
  if (status >= 500) return { code: "upstream_error", message: `OpenRouter or the model provider failed (HTTP ${status}): ` + msg, retryable: true, retryAfterMs };
  if (status === 402) return { code: "insufficient_credits", message: "OpenRouter refused the call for lack of credits or a key spending limit: " + msg };
  if (status === 401 || status === 403) return { code: "auth_error", message: `OpenRouter rejected the API key (HTTP ${status}): ` + msg };
  if (status === 408) return { code: "upstream_error", message: "OpenRouter request timed out: " + msg };
  return { code: "invalid_request", message: `OpenRouter rejected the request (HTTP ${status}): ` + msg };
}

function errorFromStreamChunk(err: any): SampleError {
  const code = err?.code;
  const n = typeof code === "number" ? code : /^\d+$/.test(String(code)) ? Number(code) : NaN;
  if (n === 429 || /rate.?limit/i.test(String(code))) return { code: "rate_limited", message: "Rate limited mid-stream: " + String(err?.message ?? ""), retryable: true };
  if ((n >= 500 && n < 600) || /server_error|overloaded|unavailable/i.test(String(code))) return { code: "upstream_error", message: "The provider failed mid-stream: " + String(err?.message ?? ""), retryable: true };
  return { code: "upstream_error", message: "The provider reported an error mid-stream: " + String(err?.message ?? code ?? "unknown") };
}

export function createOpenRouterSample(o: OpenRouterOptions) {
  const fetchImpl = o.fetchImpl ?? fetch;
  const baseUrl = (o.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const sleep = o.sleep ?? defaultSleep;
  const maxRetries = o.maxRetries ?? 3;
  const ttl = o.cacheTtlSeconds ?? 300;

  async function record(r: CallRecord) { try { await o.onCall?.(r); } catch (e) { console.warn("[llm] could not record call:", (e as Error).message); } }

  /** One HTTP attempt with streaming. Returns the reply or throws a SampleError. */
  async function attempt(model: string, messages: Msg[], maxTokens: number, opts: any): Promise<{ text: string; finish: string; usage: any }> {
    const body: any = { model, messages, stream: true, max_tokens: maxTokens };
    if (o.reasoningEffort) body.reasoning = { effort: o.reasoningEffort };
    let res: Response;
    try {
      res = await fetchImpl(baseUrl + "/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${o.apiKey}`, "Content-Type": "application/json", "X-OpenRouter-Title": o.appTitle ?? "Monetize Brands SEO Machine", "HTTP-Referer": o.appUrl ?? "https://seo.monetizebrands.com" },
        body: JSON.stringify(body),
        signal: opts?.signal,
      });
    } catch (e: any) {
      if (opts?.signal?.aborted || e?.name === "AbortError") throw { code: "cancelled", message: "Stopped" } as SampleError;
      throw { code: "upstream_error", message: "Could not reach OpenRouter: " + String(e?.message ?? e), retryable: true } as SampleError;
    }
    if (!res.ok) {
      let j: any = null; try { j = await res.json(); } catch { /* not json */ }
      throw errorFromStatus(res.status, j, res.headers.get("retry-after"));
    }
    let text = "", finish = "", usage: any = null, buf = "";
    const reader = (res.body as any).getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line || line.startsWith(":") || !line.startsWith("data:")) continue; // comments keep the connection alive
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let chunk: any; try { chunk = JSON.parse(data); } catch { continue; }
          if (chunk.error) { const e = errorFromStreamChunk(chunk.error); e.text = text; throw e; }
          const ch = chunk.choices?.[0];
          const delta = ch?.delta?.content;
          if (typeof delta === "string" && delta) { text += delta; try { opts?.onText?.({ text, delta }); } catch { /* the caller's display error must not fail the call */ } }
          if (ch?.finish_reason) finish = ch.finish_reason;
          if (chunk.usage) usage = chunk.usage;
        }
      }
    } catch (e: any) {
      if (opts?.signal?.aborted || e?.name === "AbortError") throw { code: "cancelled", message: "Stopped", text } as SampleError;
      if (e && typeof e.code === "string") throw e;
      throw { code: "upstream_error", message: "The stream broke: " + String(e?.message ?? e), text, retryable: true } as SampleError;
    }
    if (finish === "error") throw { code: "upstream_error", message: "The provider ended the stream with an error", text, retryable: true } as SampleError;
    return { text, finish, usage };
  }

  async function call(input: string | Msg[], opts: any, isJson: boolean): Promise<{ text: string; truncated: boolean }> {
    const messages: Msg[] = typeof input === "string" ? [{ role: "user", content: input }] : input.map((m) => ({ role: m.role, content: String(m.content) }));
    if (!messages.length || messages[messages.length - 1].role !== "user") throw { code: "invalid_request", message: "input must end with a user turn" };
    const role = inferRole(input, opts, isJson);
    const model = o.models[role];
    const maxTokens = o.maxTokens[role];
    const promptJson = JSON.stringify(messages);
    const promptSha256 = sha256(promptJson);
    const cacheKey = "llm:" + sha256([model, role, isJson ? "json" : "text", maxTokens, o.reasoningEffort ?? "", promptJson].join("\u0000"));
    const useCache = !!o.cache && opts?.cache !== false;
    if (useCache) {
      const hit = await o.cache!.get(cacheKey).catch(() => null);
      if (hit) {
        const v = JSON.parse(hit);
        try { opts?.onText?.({ text: v.text, delta: v.text }); } catch { /* display only */ }
        await record({ role, model, mock: false, status: "cache_hit", truncated: v.truncated, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, latencyMs: 0, attempt: 1, promptSha256, prompt: messages, output: v.text });
        return v;
      }
    }
    for (let n = 0; ; n++) {
      const t0 = Date.now();
      try {
        const r = await attempt(model, messages, maxTokens, opts);
        const u = r.usage ?? {};
        const truncated = r.finish === "length";
        await record({
          role, model, mock: false, status: "ok", finishReason: r.finish, truncated,
          inputTokens: u.prompt_tokens ?? 0, outputTokens: u.completion_tokens ?? 0,
          cachedTokens: u.prompt_tokens_details?.cached_tokens ?? 0, reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
          costUsd: Number(u.cost ?? 0), latencyMs: Date.now() - t0, attempt: n + 1, promptSha256, prompt: messages, output: r.text,
        });
        if (!r.text.trim()) {
          throw { code: truncated ? "empty_completion" : "empty_completion", message: truncated ? "The model used its whole output budget before writing anything (reasoning). Raise llm.max_tokens for this role." : "The model returned no text." } as SampleError;
        }
        const out = { text: r.text, truncated };
        if (useCache) await o.cache!.set(cacheKey, JSON.stringify(out), ttl).catch(() => {});
        return out;
      } catch (e: any) {
        const err: SampleError = e && typeof e.code === "string" ? e : { code: "upstream_error", message: String(e?.message ?? e) };
        if (err.code !== "empty_completion") {
          await record({ role, model, mock: false, status: err.code === "cancelled" ? "cancelled" : "error", errorCode: err.code, truncated: false, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, latencyMs: Date.now() - t0, attempt: n + 1, promptSha256, prompt: messages, output: err.text ?? "" });
        }
        if (err.retryable && n < maxRetries && !opts?.signal?.aborted) {
          const backoff = err.retryAfterMs ?? Math.min(30_000, 1000 * 2 ** n + Math.floor(Math.random() * 250));
          await sleep(backoff, opts?.signal);
          continue;
        }
        const { retryable, retryAfterMs, ...plain } = err;
        throw plain;
      }
    }
  }

  const sample: any = (input: string | Msg[], opts?: any) => call(input, opts ?? {}, false);
  sample.json = async (input: string | Msg[], opts?: any) => parseJsonReply((await call(input, opts ?? {}, true)).text);
  return sample as ((input: string | Msg[], opts?: any) => Promise<{ text: string; truncated: boolean }>) & { json(input: string | Msg[], opts?: any): Promise<unknown> };
}

/**
 * Look up each configured model on OpenRouter (single-model endpoint; 404 = no such model)
 * and return its per-token prices. Used at startup to warn about retired model IDs.
 * Docs: https://openrouter.ai/docs/guides/overview/models
 */
export async function checkModels(ids: string[], fetchImpl: typeof fetch = fetch, baseUrl = "https://openrouter.ai/api/v1"): Promise<{ missing: string[]; prices: Record<string, { prompt: number; completion: number }>; unreachable: boolean }> {
  const missing: string[] = []; const prices: Record<string, { prompt: number; completion: number }> = {};
  let unreachable = false;
  for (const id of Array.from(new Set(ids))) {
    try {
      const r = await fetchImpl(`${baseUrl}/model/${id}`);
      if (r.status === 404) { missing.push(id); continue; }
      if (!r.ok) { unreachable = true; continue; }
      const j: any = await r.json();
      const m = j?.data ?? j;
      prices[id] = { prompt: Number(m?.pricing?.prompt ?? NaN), completion: Number(m?.pricing?.completion ?? NaN) };
    } catch { unreachable = true; }
  }
  return { missing, prices, unreachable };
}
