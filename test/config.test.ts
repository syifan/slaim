import { describe, expect, it } from "vitest";
import { BUILTIN_GITHUB_CLIENT_ID, parseConfig } from "../src/config.ts";
import { agentModel } from "../src/policy/model.ts";

const model = (agent: Record<string, unknown>, env: Record<string, string> = {}) =>
  agentModel(parseConfig({ agent }).agent, env) as { provider: string; modelId: string } | null;

describe("config", () => {
  it("has working defaults and rejects unknown keys", () => {
    const config = parseConfig({});
    expect(config).toMatchObject({
      listen: { host: "127.0.0.1", port: 8420 },
      retentionDays: 365,
      auth: { admins: [], devMode: false, githubClientId: BUILTIN_GITHUB_CLIENT_ID },
      ssh: { user: "slaim", workDir: "slaim" },
      agent: { provider: "openai" },
    });
    expect(() => parseConfig({ lisen: {} })).toThrow();
    expect(() => parseConfig({ ssh: { workDir: "../escape" } })).toThrow();
  });
});

describe("policy agent model", () => {
  it("defaults to OpenAI gpt-6.2-sol, with the key from the config or the environment", () => {
    expect(model({}, { OPENAI_API_KEY: "sk-test" })).toMatchObject({ modelId: "gpt-6.2-sol" });
    expect(model({}, { OPENAI_API_KEY: "sk-test" })!.provider).toContain("openai");
    expect(model({ apiKey: "sk-test", model: "other-model", baseURL: "http://localhost:1234/v1" })).toMatchObject({ modelId: "other-model" });
  });

  it("supports Anthropic as a provider", () => {
    const m = model({ provider: "anthropic", model: "some-claude-model" }, { ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(m).toMatchObject({ modelId: "some-claude-model" });
    expect(m!.provider).toContain("anthropic");
    // Each provider reads its own key.
    expect(model({ provider: "anthropic", model: "some-claude-model" }, { OPENAI_API_KEY: "sk-test" })).toBeNull();
    // There is no default model for it.
    expect(() => parseConfig({ agent: { provider: "anthropic" } })).toThrow(/agent\.model is required/);
  });

  it("is off without a key, and rejects unknown providers", () => {
    expect(model({})).toBeNull();
    expect(() => parseConfig({ agent: { provider: "acme" } })).toThrow();
  });
});
