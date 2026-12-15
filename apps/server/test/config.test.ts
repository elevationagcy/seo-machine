import { describe, expect, it } from "vitest";
import { describeConfig, loadConfig } from "../src/config.js";

describe("config", () => {
  it("never puts secrets in the startup log", () => {
    const cfg = loadConfig({ DATABASE_URL: "postgres://seo:dbsecret123@postgres:5432/seo", REDIS_URL: "redis://:redissecret456@redis:6379", OPENROUTER_API_KEY: "sk-or-v1-abcdef" } as any);
    const text = JSON.stringify(describeConfig(cfg));
    for (const s of ["dbsecret123", "redissecret456", "sk-or-v1-abcdef"]) expect(text).not.toContain(s);
    expect(text).toContain("postgres://seo:***@postgres");
    expect(text).toContain("redis://:***@redis");
    expect(describeConfig(cfg).openrouterKey).toBe("set");
  });
  it("reads models from owner.yaml", () => {
    const cfg = loadConfig({} as any);
    expect(cfg.llm.models.writer).toBe("anthropic/claude-sonnet-5.5");
    expect(cfg.llm.models.premium_optional).toBe("anthropic/claude-opus-5.5");
  });
});
