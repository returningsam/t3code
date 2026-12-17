import { ProviderDriverKind, ProviderInstanceId, type PrOutcomeReport } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPrOutcomesView,
  formatHarnessFallback,
  formatLensLabel,
  formatRoutingReason,
  resolveModel,
  resolveProvider,
  stripTrailingEffort,
  type PrOutcomeProviderInfo,
} from "./prOutcomesView";

const baseReport = (overrides: Partial<PrOutcomeReport> = {}): PrOutcomeReport => ({
  days: 30,
  repo: null,
  repos: [],
  counts: { dispatches: 0, reviews: 0, prOutcomes: 0 },
  routing: [],
  rateLimitsByProvider: [],
  prQuality: [],
  reviews: [],
  mixedThreeReviewer: { confirmed: 0, nonImplementerUnique: 0, share: null },
  piLocal: { runs: 0, fallbacks: 0, share: null },
  harnessFallbacks: [],
  ...overrides,
});

const providers: readonly PrOutcomeProviderInfo[] = [
  {
    instanceId: ProviderInstanceId.make("antigravityCli"),
    driver: ProviderDriverKind.make("antigravityCli"),
    displayName: "Antigravity CLI",
    models: [
      { slug: "gemini-4-neon-2", name: "Gemini Neon Next" },
      { slug: "gemini-pro-exp", name: "Gemini Pro Next" },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("antigravityCli_deny"),
    driver: ProviderDriverKind.make("antigravityCli"),
    displayName: "Antigravity CLI (deny and continue)",
    models: [],
  },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus"] }],
  },
];

describe("stripTrailingEffort", () => {
  it("strips known trailing effort suffixes except wt: names and numeric slugs", () => {
    expect(stripTrailingEffort("fable-5.2-high")).toEqual({
      slug: "fable-5.2",
      suffixEffort: "high",
    });
    expect(stripTrailingEffort("hydrogen-l-tf-XHIGH")).toEqual({
      slug: "hydrogen-l-tf",
      suffixEffort: "xhigh",
    });
    expect(stripTrailingEffort("wt:herd-reviewer-high")).toEqual({
      slug: "wt:herd-reviewer-high",
      suffixEffort: null,
    });
    expect(stripTrailingEffort("claude-opus-5-5")).toEqual({
      slug: "claude-opus-5-5",
      suffixEffort: null,
    });
    expect(stripTrailingEffort("-high")).toEqual({ slug: "-high", suffixEffort: null });
  });
});

describe("provider and model resolution", () => {
  it("resolves configured instances, known driver prefixes, and unknown values", () => {
    expect(resolveProvider("antigravityCli_deny", providers)).toMatchObject({
      driverKind: "antigravityCli",
      driverLabel: "Antigravity CLI",
      instanceLabel: "Antigravity CLI (deny and continue)",
    });
    expect(
      resolveProvider("antigravityCli_antigravity_cli_deny_and_continue", providers),
    ).toMatchObject({
      driverKind: "antigravityCli",
      driverLabel: "Antigravity CLI",
      instanceLabel: "antigravityCli_antigravity_cli_deny_and_continue",
    });
    expect(resolveProvider("claudeAgent", providers)).toMatchObject({
      driverKind: "claudeAgent",
      driverLabel: "Claude",
      instanceLabel: "Claude",
    });
    expect(resolveProvider("custom-runner", providers)).toMatchObject({
      driverKind: null,
      driverLabel: "custom-runner",
      instanceLabel: "custom-runner",
    });
    expect(resolveProvider("unknown", providers)).toMatchObject({
      isUnknown: true,
      driverKind: null,
      driverLabel: "Not recorded",
    });
  });

  it("matches catalog models across same-driver partial catalogs, slugified names, and avoids cross-provider lookup for default/auto", () => {
    const deny = providers[1]!;
    expect(
      resolveModel("gemini-4-neon-2", {
        providers,
        matchedProvider: deny,
        driverKind: deny.driver,
      }).label,
    ).toBe("Gemini Neon Next");
    expect(resolveModel("gemini-pro-next", { providers, family: "gemini" }).label).toBe(
      "Gemini Pro Next",
    );
    expect(resolveModel("opus-high", { providers, family: "claude" })).toMatchObject({
      label: "Claude Opus 5.5",
      suffixEffort: "high",
    });
    const withDefault: readonly PrOutcomeProviderInfo[] = [
      ...providers,
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        models: [{ slug: "default", name: "Codex Default" }],
      },
    ];
    expect(resolveModel("default", { providers: withDefault, family: "gemini" }).label).toBe(
      "default",
    );
    expect(resolveModel("default", { providers: withDefault, family: "openai" }).label).toBe(
      "Codex Default",
    );
  });

  it("humanizes known slugs and snake_case while keeping free-text sentences intact", () => {
    expect(formatRoutingReason("hard_floor")).toBe("Quota floor");
    expect(formatRoutingReason("custom_bucket_tie")).toBe("Custom bucket tie");
    expect(formatRoutingReason("Switched because Claude quota hit zero")).toBe(
      "Switched because Claude quota hit zero",
    );
    expect(formatLensLabel("risk-auth-flow")).toBe("Risk: auth flow");
    expect(formatHarnessFallback("pi_local_timeout")).toBe("Local model timed out");
  });
});

describe("buildPrOutcomesView", () => {
  it("merges same-driver instances, computes weighted fix rounds, sorts unknown last, and hides all-zero columns", () => {
    const view = buildPrOutcomesView(
      baseReport({
        prQuality: [
          {
            provider: "unknown",
            model: "unknown",
            effort: "unknown",
            prs: 50,
            opened: 50,
            merged: 0,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 0,
          },
          {
            provider: "antigravityCli",
            model: "gemini-4-neon-2",
            effort: "high",
            prs: 4,
            opened: 4,
            merged: 3,
            stopped: 1,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 1,
          },
          {
            provider: "antigravityCli_deny",
            model: "gemini-4-neon-2",
            effort: "xhigh",
            prs: 2,
            opened: 2,
            merged: 2,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 4,
          },
          {
            provider: "claudeAgent",
            model: "opus",
            effort: "high",
            prs: 2,
            opened: 2,
            merged: 2,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 0.5,
          },
        ],
      }),
      providers,
    );

    expect(view.modelColumns).toEqual({
      showStopped: true,
      showDropped: false,
      showRateLimited: false,
    });
    expect(view.models.map((row) => [row.modelLabel, row.prs, row.isUnknown])).toEqual([
      ["Gemini Neon Next", 6, false],
      ["Claude Opus 5.5", 2, false],
      ["Not recorded", 50, true],
    ]);
    const neon = view.models[0]!;
    expect(neon.avgFixRounds).toBe(2);
    expect(neon.instanceLabels).toEqual(["Antigravity CLI", "Antigravity CLI (deny and continue)"]);
    expect(neon.efforts.map((effort) => [effort.effortLabel, effort.prs])).toEqual([
      ["High", 4],
      ["Extra high", 2],
    ]);
    expect(view.models[1]!.isLowSample).toBe(true);
  });

  it("enforces leaderboard cutoffs, tie-breaks, disambiguation, and low-sample precision muting", () => {
    const view = buildPrOutcomesView(
      baseReport({
        prQuality: [
          {
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            effort: "high",
            prs: 4,
            opened: 4,
            merged: 4,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 1,
          },
          {
            provider: "antigravityCli",
            model: "claude-opus-5-5",
            effort: "high",
            prs: 3,
            opened: 3,
            merged: 3,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 0.5,
          },
          {
            provider: "claudeAgent",
            model: "claude-sonnet-4-6",
            effort: "medium",
            prs: 2,
            opened: 2,
            merged: 2,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 0,
          },
          {
            provider: "unknown",
            model: "unknown",
            effort: "unknown",
            prs: 20,
            opened: 20,
            merged: 20,
            stopped: 0,
            dropped: 0,
            rateLimited: 0,
            avgFixRounds: 0,
          },
        ],
        reviews: [
          {
            family: "claude",
            model: "opus",
            effort: "high",
            lens: "correctness",
            runs: 2,
            proposed: 10,
            blocking: 4,
            worthFixing: 2,
            rejected: 2,
            nits: 0,
            uniqueConfirmed: 2,
            precision: 75,
          },
          {
            family: "anthropic",
            model: "claude-opus-5-5",
            effort: "high",
            lens: "regressions",
            runs: 1,
            proposed: 4,
            blocking: 2,
            worthFixing: 0,
            rejected: 0,
            nits: 0,
            uniqueConfirmed: 1,
            precision: 100,
          },
          {
            family: "gemini",
            model: "gemini-4-neon-2",
            effort: "high",
            lens: "correctness",
            runs: 3,
            proposed: 9,
            blocking: 5,
            worthFixing: 3,
            rejected: 1,
            nits: 0,
            uniqueConfirmed: 4,
            precision: 88.9,
          },
        ],
      }),
      providers,
    );

    expect(
      view.leaders.highestMergeRate.map((entry) => [entry.modelLabel, entry.qualifier, entry.prs]),
    ).toEqual([
      ["Claude Opus 5.5", "Claude", 4],
      ["Claude Opus 5.5", "Antigravity CLI", 3],
    ]);
    expect(view.leaders.fewestFixRounds[0]?.qualifier).toBe("Antigravity CLI");
    expect(view.leaders.mostUsed[0]?.qualifier).toBe("Claude");

    // Claude Opus 5.5 merges claude + anthropic across lenses: 3 runs, 8 confirmed / 10 judged = 80%.
    expect(view.leaders.highestPrecision.map((entry) => [entry.modelLabel, entry.judged])).toEqual([
      ["Claude Opus 5.5", 10],
    ]);
    expect(
      view.leaders.mostUniqueCatches.map((entry) => [entry.modelLabel, entry.uniqueConfirmed]),
    ).toEqual([
      ["Gemini Neon Next", 4],
      ["Claude Opus 5.5", 3],
    ]);

    const opusReview = view.reviews.find((row) => row.modelLabel === "Claude Opus 5.5")!;
    const neonReview = view.reviews.find((row) => row.modelLabel === "Gemini Neon Next")!;
    expect(opusReview.isLowSample).toBe(false);
    expect(neonReview.isLowSample).toBe(true);
    expect(opusReview.familyLabel).toBe("Anthropic");
    expect(opusReview.breakdowns).toHaveLength(2);
  });
});
