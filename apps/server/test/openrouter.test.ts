/** OpenRouter client against a local fake server that speaks the documented wire format. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkModels, createOpenRouterSample, inferRole, parseJsonReply, type CallRecord } from "../src/llm/openrouter.js";

type Script = (req: { body: any; headers: Record<string, any> }, res: any) => void;
let server: Server; let base = ""; let queue: Script[] = []; let seen: Array<{ body: any; headers: any }> = [];

const sse = (res: any, chunks: any[], { done = true } = {}) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(": OPENROUTER PROCESSING\n\n");
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
};
const textReply = (text: string, finish = "stop", usage: any = { prompt_tokens: 100, completion_tokens: 20, cost: 0.0004, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 5 } }) => (_r: any, res: any) => {
  const parts = text.match(/.{1,7}/gs) ?? [""];
  sse(res, [...parts.map((p, i) => ({ choices: [{ delta: { content: p }, finish_reason: i === parts.length - 1 ? finish : null }] })), { choices: [], usage }]);
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null; seen.push({ body, headers: req.headers });
      if (req.url?.startsWith("/model/")) {
        const id = req.url.slice(7);
        if (id === "anthropic/claude-sonnet-5.5") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ data: { id, pricing: { prompt: "0.000002", completion: "0.00001" } } })); }
        else { res.writeHead(404); res.end("{}"); }
        return;
      }
      const s = queue.shift(); if (!s) { res.writeHead(500); res.end(JSON.stringify({ error: { code: 500, message: "no script" } })); return; }
      s({ body, headers: req.headers }, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => { queue = []; seen = []; });

const models = { writer: "m/writer", reviewer: "m/reviewer", reviser: "m/reviser", support: "m/support" };
const maxTokens = { writer: 32000, reviewer: 16000, reviser: 32000, support: 12000 };
function make(extra: any = {}) {
  const calls: CallRecord[] = []; const sleeps: number[] = [];
  const store = new Map<string, string>();
  const sample = createOpenRouterSample({
    apiKey: "test-key", models, maxTokens, reasoningEffort: "medium", baseUrl: base,
    onCall: (r) => { calls.push(r); }, sleep: async (ms) => { sleeps.push(ms); },
    cache: { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); } }, ...extra,
  });
  return { sample, calls, sleeps, store };
}
const WRITER = "You are a senior SEO copywriter at a local-marketing agency. You are writing one landing page.";
const REVISER = "You are a senior SEO copywriter at a local-marketing agency revising one landing page.";

describe("role inference", () => {
  it("maps v2 prompts to roles", () => {
    expect(inferRole(WRITER, { modelTier: "complex" }, false)).toBe("writer");
    expect(inferRole(REVISER, { modelTier: "complex" }, false)).toBe("reviser");
    expect(inferRole("You are a senior SEO at a local-marketing agency improving one EXISTING live page", {}, false)).toBe("writer");
    expect(inferRole("anything", { modelTier: "complex" }, true)).toBe("reviewer");
    expect(inferRole("You are the SEO strategist", { modelTier: "default" }, true)).toBe("support");
    expect(inferRole([{ role: "user", content: REVISER }, { role: "assistant", content: "x" }, { role: "user", content: "continue" }] as any, {}, false)).toBe("reviser");
  });
});

describe("text calls", () => {
  it("streams, reports progress, records usage and cost, sends the documented request", async () => {
    const { sample, calls } = make();
    queue.push(textReply("Hello world, this is a page."));
    const deltas: string[] = [];
    const r = await sample(WRITER, { modelTier: "complex", onText: ({ delta }: any) => deltas.push(delta) });
    expect(r).toEqual({ text: "Hello world, this is a page.", truncated: false });
    expect(deltas.join("")).toBe(r.text);
    const req = seen[0];
    expect(req.headers.authorization).toBe("Bearer test-key");
    expect(req.headers["x-openrouter-title"]).toBeTruthy();
    expect(req.body).toMatchObject({ model: "m/writer", stream: true, max_tokens: 32000, reasoning: { effort: "medium" }, messages: [{ role: "user", content: WRITER }] });
    expect(req.body.usage).toBeUndefined(); // deprecated; usage is always returned
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ role: "writer", model: "m/writer", status: "ok", inputTokens: 100, outputTokens: 20, cachedTokens: 10, reasoningTokens: 5, costUsd: 0.0004, truncated: false, finishReason: "stop" });
    expect(calls[0].promptSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("marks finish_reason length as truncated", async () => {
    const { sample } = make();
    queue.push(textReply("Part one of the page", "length"));
    expect(await sample(REVISER, {})).toEqual({ text: "Part one of the page", truncated: true });
    expect(seen[0].body.model).toBe("m/reviser");
  });

  it("fails clearly when reasoning used the whole budget and nothing was written", async () => {
    const { sample } = make();
    queue.push(textReply("", "length"));
    await expect(sample(WRITER, {})).rejects.toMatchObject({ code: "empty_completion" });
  });

  it("accepts a message list (continuation calls)", async () => {
    const { sample } = make();
    queue.push(textReply("more"));
    await sample([{ role: "user", content: WRITER }, { role: "assistant", content: "start" }, { role: "user", content: "Continue" }] as any, {});
    expect(seen[0].body.messages).toHaveLength(3);
  });
});

describe("errors and retries", () => {
  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const { sample, sleeps, calls } = make();
    queue.push((_r, res) => { res.writeHead(429, { "Retry-After": "2", "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { code: 429, message: "slow down" } })); });
    queue.push(textReply("ok text"));
    expect((await sample(WRITER, {})).text).toBe("ok text");
    expect(sleeps).toEqual([2000]);
    expect(calls.map((c) => c.status)).toEqual(["error", "ok"]);
    expect(calls[1].attempt).toBe(2);
  });

  it("retries 5xx with backoff at most 3 times, then gives up with a rate/upstream code", async () => {
    const { sample, sleeps } = make();
    for (let i = 0; i < 4; i++) queue.push((_r, res) => { res.writeHead(502, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { code: 502, message: "bad gateway" } })); });
    await expect(sample(WRITER, {})).rejects.toMatchObject({ code: "upstream_error" });
    expect(sleeps).toHaveLength(3);
    expect(seen).toHaveLength(4);
  });

  it("gives up on persistent 429 with code rate_limited (the queue then pauses, as in v2)", async () => {
    const { sample } = make();
    for (let i = 0; i < 4; i++) queue.push((_r, res) => { res.writeHead(429); res.end("{}"); });
    await expect(sample(WRITER, {})).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("does not retry 402 (credits) or 401 (key)", async () => {
    const { sample } = make();
    queue.push((_r, res) => { res.writeHead(402, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } })); });
    await expect(sample(WRITER, {})).rejects.toMatchObject({ code: "insufficient_credits" });
    queue.push((_r, res) => { res.writeHead(401); res.end("{}"); });
    await expect(sample(WRITER, {})).rejects.toMatchObject({ code: "auth_error" });
    expect(seen).toHaveLength(2);
  });

  it("handles a mid-stream error chunk under HTTP 200", async () => {
    const { sample } = make({ maxRetries: 0 });
    queue.push((_r, res) => sse(res, [{ choices: [{ delta: { content: "partial" } }] }, { error: { code: "server_error", message: "Provider disconnected" }, choices: [{ delta: { content: "" }, finish_reason: "error" }] }], { done: false }));
    await expect(sample(WRITER, {})).rejects.toMatchObject({ code: "upstream_error" });
  });

  it("stops promptly on abort with code cancelled", async () => {
    const { sample, calls } = make();
    queue.push((_r, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "slow" } }] })}\n\n`); /* never ends */ setTimeout(() => res.end(), 3000); });
    const ac = new AbortController();
    const p = sample(WRITER, { signal: ac.signal, onText: () => ac.abort() });
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    expect(calls[0].status).toBe("cancelled");
  });
});

describe("cache and JSON", () => {
  it("serves identical calls from cache, and skips cache when asked", async () => {
    const { sample, calls } = make();
    queue.push(textReply("cached body"));
    await sample(WRITER, {});
    expect((await sample(WRITER, {})).text).toBe("cached body");
    expect(seen).toHaveLength(1);
    expect(calls.map((c) => c.status)).toEqual(["ok", "cache_hit"]);
    queue.push(textReply("fresh body"));
    expect((await sample(WRITER, { cache: false })).text).toBe("fresh body");
  });

  it("parses JSON replies tolerantly (bare, fenced, wrapped in prose)", async () => {
    expect(parseJsonReply('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonReply('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJsonReply('Sure! {"a":3} hope it helps')).toEqual({ a: 3 });
    expect(() => parseJsonReply("no json")).toThrow();
    const { sample } = make();
    queue.push(textReply('```json\n{"overall": 7.5}\n```'));
    expect(await sample.json("Review this", { modelTier: "complex" })).toEqual({ overall: 7.5 });
    expect(seen[0].body.model).toBe("m/reviewer");
  });
});

describe("model check", () => {
  it("flags retired model IDs and reads prices", async () => {
    const r = await checkModels(["anthropic/claude-sonnet-5.5", "anthropic/retired-model"], fetch, base);
    expect(r.missing).toEqual(["anthropic/retired-model"]);
    expect(r.prices["anthropic/claude-sonnet-5.5"]).toEqual({ prompt: 0.000002, completion: 0.00001 });
  });
});
