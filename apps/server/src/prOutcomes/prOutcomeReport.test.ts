import { describe, expect, it } from "@effect/vitest";
import type { PrOutcomeEvent } from "@t3tools/contracts";

import { buildPrOutcomeReport } from "./prOutcomeReport.ts";

const ts = "2026-12-01T00:00:00.000Z";
const report = (events: ReadonlyArray<PrOutcomeEvent>, repo?: string) =>
  buildPrOutcomeReport(events, { days: 30, repo });

describe("buildPrOutcomeReport", () => {
  it("follows one PR across its key, thread, and URL, and starts a new one when a merged key is reused", () => {
    const pr = (fields: Omit<Extract<PrOutcomeEvent, { type: "pr_outcome" }>, "type" | "ts">) =>
      ({ type: "pr_outcome", ts, repo: "demo", ...fields }) as const;
    const { prQuality } = report([
      pr({ pr_key: "P1", event: "fix_round", provider: "codex" }),
      pr({
        pr_key: "P1",
        pr_thread_id: "t1",
        event: "opened",
        provider: "claudeAgent",
        model: "opus",
        effort: "high",
      }),
      pr({ pr_thread_id: "t1", pr_url: "https://github.com/o/demo/pull/1", event: "fix_round" }),
      pr({ pr_url: "https://github.com/o/demo/pull/1", event: "merged", fix_rounds: 1 }),
      pr({ pr_key: "P1", event: "opened", provider: "codex", model: "gpt", effort: "low" }),
      pr({ pr_key: "P1", event: "rate_limited", provider: "codex" }),
    ]);
    expect(prQuality).toEqual([
      {
        provider: "claudeAgent",
        model: "opus",
        effort: "high",
        prs: 1,
        opened: 1,
        merged: 1,
        stopped: 0,
        dropped: 0,
        rateLimited: 0,
        avgFixRounds: 2,
      },
      {
        provider: "codex",
        model: "gpt",
        effort: "low",
        prs: 1,
        opened: 1,
        merged: 0,
        stopped: 0,
        dropped: 0,
        rateLimited: 1,
        avgFixRounds: 0,
      },
    ]);
  });

  it("scores reviewers by lens and counts catches only a non-implementer family made", () => {
    const result = report([
      {
        type: "review",
        ts,
        repo: "demo",
        implementer_family: "gemini",
        mixed: true,
        reviewer_count: 3,
        reviewers: [
          {
            lens: " Correctness ",
            family: "anthropic",
            model: "opus",
            blocking: 2,
            worth_fixing: 2,
            rejected: 1,
            unique_confirmed: 3,
          },
          {
            lens: "regressions",
            family: "gemini",
            model: "neon",
            blocking: 1,
            unique_confirmed: 1,
          },
          {
            lens: "conventions",
            family: "local",
            model: "qwen",
            provider: "pi-local",
            rejected: 4,
            fallback: "pi_local_timeout",
          },
        ],
      },
    ]);
    expect(result.reviews.map((row) => [row.family, row.lens, row.precision])).toEqual([
      ["anthropic", "correctness", 80],
      ["gemini", "regressions", 100],
      ["local", "conventions", 0],
    ]);
    // 4 unique catches plus 1 finding two reviewers shared.
    expect(result.mixedThreeReviewer).toEqual({ confirmed: 5, nonImplementerUnique: 3, share: 60 });
    expect(result.piLocal).toEqual({ runs: 1, fallbacks: 1, share: 100 });
    expect(result.harnessFallbacks).toEqual([{ name: "pi_local_timeout", count: 1 }]);
  });

  it("averages the chosen model's headroom per routing reason and filters by repo", () => {
    const dispatch = (repo: string, left: number) =>
      ({
        type: "dispatch",
        ts,
        repo,
        chosen_provider: "claudeAgent",
        chosen_model: "opus",
        routing_reason: "default",
        headroom: { "claudeAgent:opus": { left }, "codex:gpt": { left: 1 } },
      }) as const;
    const result = report([dispatch("a", 40), dispatch("a", 61), dispatch("b", 0)], "a");
    expect(result.repos).toEqual(["a", "b"]);
    expect(result.routing).toEqual([
      { provider: "claudeAgent", reason: "default", dispatches: 2, avgHeadroomLeft: 50.5 },
    ]);
    expect(report([dispatch("a", 40), dispatch("b", 0)], "").counts.dispatches).toBe(2);
  });
});
