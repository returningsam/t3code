import { describe, expect, it } from "@effect/vitest";
import type { PrOutcomeEvent } from "@t3tools/contracts/prOutcomes";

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

  it("strips trailing effort suffixes except wt: agents and groups review rows by effort", () => {
    const result = report([
      {
        type: "pr_outcome",
        ts,
        repo: "demo",
        pr_key: "P1",
        event: "opened",
        provider: "claudeAgent",
        model: "fable-5.2-high",
      },
      {
        type: "pr_outcome",
        ts,
        repo: "demo",
        pr_key: "P2",
        event: "opened",
        provider: "claudeAgent",
        model: "fable-5.2-HIGH",
        effort: "medium",
      },
      {
        type: "pr_outcome",
        ts,
        repo: "demo",
        pr_key: "P2b",
        event: "opened",
        provider: "claudeAgent",
        model: "fable-5.2-HIGH",
        effort: "high",
      },
      {
        type: "pr_outcome",
        ts,
        repo: "demo",
        pr_key: "P3",
        event: "opened",
        provider: "claudeAgent",
        model: "fable-5.2",
        effort: "unknown",
      },
      {
        type: "pr_outcome",
        ts,
        repo: "demo",
        pr_key: "P4",
        event: "opened",
        provider: "antigravityCli",
        model: "gemini-3.5-flash-extra-low",
      },
      {
        type: "review",
        ts,
        repo: "demo",
        reviewers: [
          { family: "anthropic", model: "fable-5.2-xhigh", lens: "correctness", blocking: 1 },
          {
            family: "anthropic",
            model: "fable-5.2",
            effort: "xhigh",
            lens: "correctness",
            rejected: 1,
          },
          { family: "gemini", model: "hydrogen-l-tf-medium", lens: "regressions" },
          { family: "anthropic", model: "wt:herd-reviewer-high", lens: "conventions" },
          { family: "anthropic", model: "claude-opus-5-5", lens: "risk" },
        ],
      },
    ]);
    expect(result.prQuality.map((row) => [row.model, row.effort, row.prs])).toEqual([
      ["gemini-3.5-flash", "extra-low", 1],
      ["fable-5.2", "high", 2],
      ["fable-5.2", "unknown", 1],
      ["fable-5.2-HIGH", "medium", 1],
    ]);
    expect(
      result.reviews.map((row) => [row.model, row.effort, row.lens, row.runs, row.precision]),
    ).toEqual([
      ["claude-opus-5-5", "unknown", "risk", 1, null],
      ["fable-5.2", "xhigh", "correctness", 2, 50],
      ["wt:herd-reviewer-high", "unknown", "conventions", 1, null],
      ["hydrogen-l-tf", "medium", "regressions", 1, null],
    ]);
  });

  it("backfills missing PR identity from prior events without pulling prior counts or closed keys", () => {
    type PullRequestEvent = Extract<PrOutcomeEvent, { type: "pr_outcome" }>;
    const pr = (fields: Omit<PullRequestEvent, "type" | "ts">): PullRequestEvent => ({
      type: "pr_outcome",
      ts,
      repo: "demo",
      ...fields,
    });
    const result = buildPrOutcomeReport(
      [
        pr({ pr_url: "https://github.com/o/demo/pull/1", event: "merged", provider: "codex" }),
        pr({ pr_thread_id: "t2", event: "fix_round" }),
        pr({ pr_key: "OPEN", event: "merged" }),
        pr({ pr_key: "CLOSED", event: "opened" }),
      ],
      {
        days: 7,
        repo: "demo",
        priorOutcomes: [
          pr({
            pr_url: "https://github.com/o/demo/pull/1",
            event: "opened",
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            effort: "high",
            fix_rounds: 4,
            harness_fallbacks: ["self_fallback"],
          }),
          pr({ pr_thread_id: "t2", event: "rate_limited", provider: "codex", model: "gpt-5" }),
          pr({ pr_key: "OPEN", event: "opened", provider: "antigravityCli", model: "neon-2" }),
          pr({ pr_key: "CLOSED", event: "opened", provider: "codex", model: "old-model" }),
          pr({ pr_key: "CLOSED", event: "merged" }),
          pr({ pr_key: "UNRELATED", event: "opened", provider: "codex", model: "ignored" }),
          pr({ repo: "other", pr_key: "OPEN", event: "opened", provider: "pi", model: "wrong" }),
        ],
      },
    );
    expect(result.counts.prOutcomes).toBe(4);
    expect(result.repos).toEqual(["demo"]);
    expect(result.rateLimitsByProvider).toEqual([]);
    expect(result.harnessFallbacks).toEqual([]);
    expect(
      result.prQuality.map((row) => [
        row.provider,
        row.model,
        row.effort,
        row.prs,
        row.merged,
        row.avgFixRounds,
        row.rateLimited,
      ]),
    ).toEqual([
      ["antigravityCli", "neon-2", "unknown", 1, 1, 0, 0],
      ["codex", "claude-opus-5-5", "high", 1, 1, 0, 0],
      ["codex", "gpt-5", "unknown", 1, 0, 1, 0],
      ["unknown", "unknown", "unknown", 1, 0, 0, 0],
    ]);
  });

  it("handles reused keys closed in-window, respects authoritative prior identity, and emits mutually exclusive statusCounts", () => {
    type PullRequestEvent = Extract<PrOutcomeEvent, { type: "pr_outcome" }>;
    const pr = (fields: Omit<PullRequestEvent, "type" | "ts">): PullRequestEvent => ({
      type: "pr_outcome",
      ts,
      repo: "demo",
      ...fields,
    });
    const result = buildPrOutcomeReport(
      [
        // Repro A: prior P1 closes in window, then P1 is reused with no effort.
        pr({ pr_key: "P1", event: "merged" }),
        pr({ pr_key: "P1", event: "opened", provider: "codex", model: "gpt-6-sol" }),
        // Repro B: prior P2 closes in window via URL-only event, then P2 is reused.
        pr({ pr_url: "https://github.com/o/demo/pull/2", event: "merged" }),
        pr({ pr_key: "P2", event: "rate_limited", provider: "codex" }),
        // Window-only non-authoritative fix_round must not override authoritative prior opened.
        pr({ pr_key: "P3", event: "fix_round", provider: "codex" }),
        // Stopped-then-merged PR and stopped-then-dropped PR for statusCounts precedence.
        pr({ pr_key: "P4", event: "stopped", provider: "codex", model: "gpt-6-sol" }),
        pr({ pr_key: "P4", event: "merged", provider: "codex", model: "gpt-6-sol" }),
        pr({ pr_key: "P5", event: "stopped", provider: "codex", model: "gpt-6-sol" }),
        pr({ pr_key: "P5", event: "dropped", provider: "codex", model: "gpt-6-sol" }),
        pr({ pr_key: "P6", event: "stopped", provider: "codex", model: "gpt-6-sol" }),
      ],
      {
        days: 7,
        repo: "demo",
        priorOutcomes: [
          pr({
            pr_key: "P1",
            event: "opened",
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            effort: "high",
          }),
          pr({
            pr_key: "P2",
            pr_url: "https://github.com/o/demo/pull/2",
            event: "opened",
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            effort: "high",
          }),
          pr({
            pr_key: "P3",
            event: "opened",
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            effort: "high",
          }),
        ],
      },
    );
    expect(result.prQuality.map((row) => [row.provider, row.model, row.effort, row.prs])).toEqual([
      ["claudeAgent", "claude-opus-5-5", "high", 3],
      ["codex", "gpt-6-sol", "unknown", 4],
      ["codex", "unknown", "unknown", 1],
    ]);
    // 3 merged (P1 old, P2 old, P4), 1 dropped (P5), 1 stopped (P6), 3 open (P1 new, P2 new, P3).
    expect(result.statusCounts).toEqual({ merged: 3, dropped: 1, stopped: 1, open: 3 });
  });
});
