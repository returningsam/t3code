import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reviewSettingsSection } from "./reviewSettings.ts";

describe("reviewSettingsSection", () => {
  it("formats fixed sizing by default", () => {
    expect(
      reviewSettingsSection([
        { provider: null, model: null },
        { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      ]),
    ).toBe(
      [
        "## Review settings",
        "",
        "Run 2 reviewers, one per slot:",
        "",
        "1. Automatic: pass `routingRole` for its lens.",
        '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
        "",
      ].join("\n"),
    );

    expect(reviewSettingsSection([{ provider: null, model: null }], { sizing: "fixed" })).toContain(
      "Run 1 reviewer, one per slot:",
    );
  });

  it("formats risk sizing as slot overrides without forcing a fixed count", () => {
    const single = reviewSettingsSection([{ provider: null, model: null }], { sizing: "risk" });
    expect(single).toContain(
      "Size the review from 1 to 5 by risk, or use a count from the message. Apply these slot settings to slot 1. Any extra reviewers beyond slot 1 run as automatic slots.",
    );
    expect(single).not.toContain("Run 1 reviewer");

    const multi = reviewSettingsSection(
      [
        { provider: null, model: null },
        { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      ],
      { sizing: "risk" },
    );
    expect(multi).toBe(
      [
        "## Review settings",
        "",
        "Size the review from 1 to 5 by risk, or use a count from the message. Apply these slot settings to slots 1 to 2. Any extra reviewers beyond slots 1 to 2 run as automatic slots.",
        "",
        "1. Automatic: follow step 4's automatic routing, using `routingRole` or an opposite-family top-tier `target` on 3+ and risk-flag reviews.",
        '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
        "",
      ].join("\n"),
    );
  });
});
