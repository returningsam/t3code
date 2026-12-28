import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { rankProvidersByMetric, usageProviderKind } from "./usageProviders";

describe("usageProviderKind", () => {
  it("maps standard driver kinds and antigravityCli to their usage provider kind", () => {
    expect(usageProviderKind(ProviderDriverKind.make("codex"))).toBe("codex");
    expect(usageProviderKind(ProviderDriverKind.make("claudeAgent"))).toBe("claude");
    expect(usageProviderKind(ProviderDriverKind.make("antigravity"))).toBe("antigravity");
    expect(usageProviderKind(ProviderDriverKind.make("antigravityCli"))).toBe("antigravity");
    expect(usageProviderKind(ProviderDriverKind.make("unknownDriver"))).toBeNull();
  });
});

describe("rankProvidersByMetric", () => {
  it("ranks by the selected metric, highest first", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 100, costUsd: 20 },
      { provider: "claude" as const, totalTokens: 200, costUsd: 10 },
    ];
    const providers = ["codex", "claude"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["claude", "codex"]);
    expect(rankProvidersByMetric(providers, totals, "cost")).toEqual(["codex", "claude"]);
  });

  it("keeps ties in input order without reordering the shared provider list", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 10, costUsd: 1 },
      { provider: "claude" as const, totalTokens: 10, costUsd: 1 },
      { provider: "grok" as const, totalTokens: 20, costUsd: 2 },
    ];
    const providers = ["claude", "codex", "grok"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["grok", "claude", "codex"]);
    expect(providers).toEqual(["claude", "codex", "grok"]);
  });
});
