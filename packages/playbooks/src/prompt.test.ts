import { describe, expect, it } from "vite-plus/test";

import { linkedPlaybook, replacePlaybookLink } from "./prompt.ts";

const IMPLEMENT_A = "[implement-playbook.md](/a/playbooks/1/implement-playbook.md)";
const IMPLEMENT_B = "[implement-playbook.md](/b/playbooks/2/implement-playbook.md)";
const REVIEW_A = "[review-playbook.md](/a/playbooks/1/review-playbook.md)";
const REVIEW_B = "[review-playbook.md](/b/playbooks/2/review-playbook.md)";

describe("playbook prompt links", () => {
  it("detects both implement and review playbook links", () => {
    expect(linkedPlaybook("Plain prompt without a playbook")).toBeNull();
    expect(linkedPlaybook(`Read ${IMPLEMENT_A} and follow it. Fix #123`)).toBe("implement");
    expect(linkedPlaybook(`Read ${REVIEW_A} and follow it. #456`)).toBe("review");
  });

  it("replaces links only for the requested playbook", () => {
    expect(
      replacePlaybookLink(
        `Read ${IMPLEMENT_A} and follow it. Then check ${IMPLEMENT_A}.`,
        `Read ${IMPLEMENT_B} and follow it. `,
        "implement",
      ),
    ).toBe(`Read ${IMPLEMENT_B} and follow it. Then check ${IMPLEMENT_B}.`);

    expect(
      replacePlaybookLink(
        `Read ${REVIEW_A} and follow it. #456`,
        `Read ${REVIEW_B} and follow it. `,
        "review",
      ),
    ).toBe(`Read ${REVIEW_B} and follow it. #456`);

    expect(
      replacePlaybookLink(
        `Read ${REVIEW_A} and follow it. #456`,
        `Read ${IMPLEMENT_B} and follow it. `,
        "review",
      ),
    ).toBe(`Read ${REVIEW_A} and follow it. #456`);
  });
});
