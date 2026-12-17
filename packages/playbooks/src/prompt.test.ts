import { describe, expect, it } from "vite-plus/test";

import { linkedPlaybooks, replacePlaybookLink } from "./prompt.ts";

const IMPLEMENT_A = "[implement-playbook.md](/a/playbooks/1/implement-playbook.md)";
const IMPLEMENT_B = "[implement-playbook.md](/b/playbooks/2/implement-playbook.md)";
const REVIEW_A = "[review-playbook.md](/a/playbooks/1/review-playbook.md)";
const REVIEW_B = "[review-playbook.md](/b/playbooks/2/review-playbook.md)";

describe("playbook prompt links", () => {
  it("detects implement, review, and combined playbook links", () => {
    expect(linkedPlaybooks("Plain prompt without a playbook")).toEqual([]);
    expect(linkedPlaybooks(`Read ${IMPLEMENT_A} and follow it. Fix #123`)).toEqual(["implement"]);
    expect(linkedPlaybooks(`Read ${REVIEW_A} and follow it. #456`)).toEqual(["review"]);
    expect(linkedPlaybooks(`Read ${IMPLEMENT_A} and ${REVIEW_A}.`)).toEqual([
      "implement",
      "review",
    ]);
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
