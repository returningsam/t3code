import type { PlaybookReviewers } from "@t3tools/contracts";

/** The section a playbook file ends with: how many reviewers to run, and how to route each. */
export function reviewSettingsSection(reviewers: PlaybookReviewers): string {
  const slots = reviewers.map((reviewer, index) =>
    reviewer.provider === null
      ? `${index + 1}. Automatic: pass \`routingRole\` for its lens.`
      : `${index + 1}. Pass \`target: { providerInstanceId: ${JSON.stringify(reviewer.provider)}, model: ${JSON.stringify(reviewer.model)} }\` and no \`routingRole\`.`,
  );
  const count = reviewers.length === 1 ? "1 reviewer" : `${reviewers.length} reviewers`;
  return ["## Review settings", "", `Run ${count}, one per slot:`, "", ...slots, ""].join("\n");
}
