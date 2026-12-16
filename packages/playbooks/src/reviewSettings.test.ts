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
      "Size the review from 1 to 5 by risk, or use a count from the message. Apply slot 1 to the first reviewer, and run any additional reviewers as automatic slots.",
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
        "Size the review from 1 to 5 by risk, or use a count from the message. Apply slots 1 to 2 in order up to the chosen reviewer count; ignore unused slots when running fewer reviewers, and run any reviewers past slot 2 as automatic slots.",
        "",
        "1. Automatic: route automatically by lens using `routingRole`, mixing top-tier model families on 3+ and risk-flag reviews.",
        '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
        "",
      ].join("\n"),
    );
  });
});
