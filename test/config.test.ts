import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { agentModel } from "../src/policy/model.ts";
import { testCluster } from "./helpers.ts";

describe("config", () => {
  it("has working defaults and rejects unknown keys", () => {
    expect(parseConfig({})).toEqual({
      listen: { host: "127.0.0.1", port: 8420 },
      publicUrl: "http://127.0.0.1:8420",
      auth: { admins: [], devMode: false },
    });
    expect(() => parseConfig({ lisen: {} })).toThrow(/lisen/);
    // Logins become directory names.
    expect(() => parseConfig({ auth: { admins: ["../escape"] } })).toThrow(/not a GitHub username/);
  });

  it("refuses the keys that have left the config file, and says where they went", () => {
    for (const key of ["ssh", "monitor", "agent"]) {
      expect(() => parseConfig({ [key]: {} })).toThrow(new RegExp(`"${key}" is no longer supported: it is set in the Admin console now`));
    }
    expect(() => parseConfig({ dataDir: "/var/lib/slaim" })).toThrow(/"dataDir" is no longer supported: the data directory is the directory slaim is started with/);
    expect(() => parseConfig({ retentionDays: 365 })).toThrow(/"retentionDays" is no longer supported/);
    expect(() => parseConfig({ auth: { githubClientId: "Iv1.custom" } })).toThrow(/"auth.githubClientId" is no longer supported: slaim always uses its built-in/);
    // All of them are named at once.
    expect(() => parseConfig({ ssh: {}, agent: {} })).toThrow(/"ssh"[^]*"agent"/);
  });
});

describe("policy agent model", () => {
  const model = (agent: Record<string, unknown>) => {
    const { settings, chatgpt } = testCluster().slaim;
    settings.addModel({ provider: "openai", ...agent }, "admin");
    return agentModel(settings.agentModels()[0]!, chatgpt) as { provider: string; modelId: string };
  };

  it("defaults to OpenAI gpt-6.2-sol", () => {
    expect(model({ apiKey: "sk-test-key" })).toMatchObject({ modelId: "gpt-6.2-sol" });
    expect(model({ apiKey: "sk-test-key" }).provider).toContain("openai");
    expect(model({ apiKey: "sk-test-key", model: "other-model", baseURL: "http://localhost:1234/v1" })).toMatchObject({ modelId: "other-model" });
  });

  it("supports Anthropic as a provider", () => {
    const m = model({ provider: "anthropic", model: "some-claude-model", apiKey: "sk-ant-test" });
    expect(m).toMatchObject({ modelId: "some-claude-model" });
    expect(m.provider).toContain("anthropic");
    // There is no default model for it.
    expect(() => model({ provider: "anthropic", apiKey: "sk-ant-test" })).toThrow(/a model is required/);
  });

  it("needs a key of its own, whatever the environment holds, and rejects unknown providers", () => {
    process.env.OPENAI_API_KEY = "sk-from-the-environment";
    process.env.ANTHROPIC_API_KEY = "sk-ant-from-the-environment";
    try {
      expect(() => model({})).toThrow(/an API key is needed/);
      expect(() => model({ provider: "anthropic", model: "some-claude-model" })).toThrow(/an API key is needed/);
    } finally {
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
    }
    expect(() => model({ provider: "acme" })).toThrow();
  });
});
