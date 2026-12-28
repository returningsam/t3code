import type { PlaybookReviewers } from "@t3tools/contracts/playbooks";

/** The section a playbook file ends with: how many reviewers to run, and how to route each. */
export function reviewSettingsSection(
  reviewers: PlaybookReviewers,
  options?: { readonly sizing?: "fixed" | "risk" },
): string {
  const sizing = options?.sizing ?? "risk";
  const slots = reviewers.map((reviewer, index) =>
    reviewer.provider === null
      ? sizing === "risk"
        ? `${index + 1}. Automatic: route automatically by lens using the review rules, mixing top-tier model families on 3+ and risk-flag reviews.`
        : `${index + 1}. Automatic: pass \`routingRole\` for its lens.`
      : `${index + 1}. Pass \`target: { providerInstanceId: ${JSON.stringify(reviewer.provider)}, model: ${JSON.stringify(reviewer.model)} }\` and no \`routingRole\`.`,
  );
  if (sizing === "risk") {
    const intro =
      reviewers.length === 1
        ? "Size the review from 1 to 5 by risk, or use an explicit count from the message that linked this file. Apply slot 1 to the first reviewer, and run any additional reviewers as automatic slots."
        : `Size the review from 1 to 5 by risk, or use an explicit count from the message that linked this file. Apply slots 1 to ${reviewers.length} in order up to the chosen reviewer count; ignore unused slots when running fewer reviewers, and run any reviewers past slot ${reviewers.length} as automatic slots.`;
    return ["## Review settings", "", intro, "", ...slots, ""].join("\n");
  }
  const count = reviewers.length === 1 ? "1 reviewer" : `${reviewers.length} reviewers`;
  return ["## Review settings", "", `Run ${count}, one per slot:`, "", ...slots, ""].join("\n");
}
