import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reviewSettingsSection } from "./reviewSettings.ts";

describe("reviewSettingsSection", () => {
  it("formats risk sizing by default and supports explicit fixed sizing", () => {
    const defaultMulti = reviewSettingsSection([
      { provider: null, model: null },
      { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    ]);
    expect(defaultMulti).toContain("Size the review from 1 to 5 by risk");
    expect(defaultMulti).not.toContain("Run 2 reviewers");

    expect(
      reviewSettingsSection(
        [
          { provider: null, model: null },
          { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
        ],
        { sizing: "fixed" },
      ),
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
      "Size the review from 1 to 5 by risk, or use an explicit count from the message that linked this file. Apply slot 1 to the first reviewer, and run any additional reviewers as automatic slots.",
    );
    expect(single).not.toContain("Run 1 reviewer");

    const multi = reviewSettingsSection(
      [
        { provider: null, model: null },
        { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      ],
      {
        sizing: "risk",
        floors: { hardFloorPercent: 25, stickyFloorPercent: 40, gapPoints: 25, tiePoints: 10 },
      },
    );
    expect(multi).toBe(
      [
        "## Review settings",
        "",
        "Size the review from 1 to 5 by risk, or use an explicit count from the message that linked this file. Apply slots 1 to 2 in order up to the chosen reviewer count; ignore unused slots when running fewer reviewers, and run any reviewers past slot 2 as automatic slots.",
        "",
        "1. Automatic: route automatically by lens using the review rules, mixing top-tier model families on 3+ and risk-flag reviews.",
        '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
        "",
        "Quota floors for explicit top-tier targets: hard floor 25%, sticky floor 40%, short-window tie 10 points.",
        "",
      ].join("\n"),
    );
  });
});
