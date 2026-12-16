import type { PlaybookReviewers } from "@t3tools/contracts";

/** The section a playbook file ends with: how many reviewers to run, and how to route each. */
export function reviewSettingsSection(
  reviewers: PlaybookReviewers,
  options?: { readonly sizing?: "fixed" | "risk" },
): string {
  const sizing = options?.sizing ?? "fixed";
  const slots = reviewers.map((reviewer, index) =>
    reviewer.provider === null
      ? sizing === "risk"
        ? `${index + 1}. Automatic: follow step 4's automatic routing, using \`routingRole\` or an opposite-family top-tier \`target\` on 3+ and risk-flag reviews.`
        : `${index + 1}. Automatic: pass \`routingRole\` for its lens.`
      : `${index + 1}. Pass \`target: { providerInstanceId: ${JSON.stringify(reviewer.provider)}, model: ${JSON.stringify(reviewer.model)} }\` and no \`routingRole\`.`,
  );
  if (sizing === "risk") {
    const slotLabel = reviewers.length === 1 ? "slot 1" : `slots 1 to ${reviewers.length}`;
    return [
      "## Review settings",
      "",
      `Size the review from 1 to 5 by risk, or use a count from the message. Apply these slot settings to ${slotLabel}. Any extra reviewers beyond ${slotLabel} run as automatic slots.`,
      "",
      ...slots,
      "",
    ].join("\n");
  }
  const count = reviewers.length === 1 ? "1 reviewer" : `${reviewers.length} reviewers`;
  return ["## Review settings", "", `Run ${count}, one per slot:`, "", ...slots, ""].join("\n");
}
