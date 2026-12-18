import { describe, expect, it } from "vite-plus/test";

import {
  formatPreparedPlaybookCommand,
  linkedPlaybooks,
  parsePlaybookCommand,
  replacePlaybookLink,
} from "./prompt.ts";

const IMPLEMENT_A = "[implement-playbook.md](/a/playbooks/1/implement-playbook.md)";
const IMPLEMENT_B = "[implement-playbook.md](/b/playbooks/2/implement-playbook.md)";
const REVIEW_A = "[review-playbook.md](/a/playbooks/1/review-playbook.md)";
const REVIEW_B = "[review-playbook.md](/b/playbooks/2/review-playbook.md)";
const SCREENSHOTS_A = "[screenshots-playbook.md](/a/playbooks/1/screenshots-playbook.md)";
const SCREENSHOTS_B = "[screenshots-playbook.md](/b/playbooks/2/screenshots-playbook.md)";
const COORDINATE_A = "[coordinate-playbook.md](/a/playbooks/1/coordinate-playbook.md)";
const COORDINATE_B = "[coordinate-playbook.md](/b/playbooks/2/coordinate-playbook.md)";
const CLEAN_A = "[clean-playbook.md](/a/playbooks/1/clean-playbook.md)";

describe("playbook prompt links", () => {
  it("detects implement, review, screenshots, coordinate, and combined playbook links", () => {
    expect(linkedPlaybooks("Plain prompt without a playbook")).toEqual([]);
    expect(linkedPlaybooks(`Read ${IMPLEMENT_A} and follow it. Fix #123`)).toEqual(["implement"]);
    expect(linkedPlaybooks(`Read ${REVIEW_A} and follow it. #456`)).toEqual(["review"]);
    expect(linkedPlaybooks(`Read ${SCREENSHOTS_A} and follow it. #789`)).toEqual(["screenshots"]);
    expect(linkedPlaybooks(`Read ${COORDINATE_A} and follow it. Batch #1`)).toEqual(["coordinate"]);
    expect(linkedPlaybooks(`Read ${CLEAN_A} and follow it.`)).toEqual(["clean"]);
    expect(
      linkedPlaybooks(`Read ${IMPLEMENT_A}, ${REVIEW_A}, ${SCREENSHOTS_A}, and ${COORDINATE_A}.`),
    ).toEqual(["implement", "review", "screenshots", "coordinate"]);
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
        `Read ${COORDINATE_A} and follow it. Batch #1`,
        `Read ${COORDINATE_B} and follow it. `,
        "coordinate",
      ),
    ).toBe(`Read ${COORDINATE_B} and follow it. Batch #1`);

    expect(
      replacePlaybookLink(
        `Read ${REVIEW_A} and follow it. #456`,
        `Read ${REVIEW_B} and follow it. `,
        "review",
      ),
    ).toBe(`Read ${REVIEW_B} and follow it. #456`);

    expect(
      replacePlaybookLink(
        `Read ${SCREENSHOTS_A} and follow it. #789`,
        `Read ${SCREENSHOTS_B} and follow it. `,
        "screenshots",
      ),
    ).toBe(`Read ${SCREENSHOTS_B} and follow it. #789`);

    expect(
      replacePlaybookLink(
        `Read ${REVIEW_A} and follow it. #456`,
        `Read ${IMPLEMENT_B} and follow it. `,
        "review",
      ),
    ).toBe(`Read ${REVIEW_A} and follow it. #456`);
  });
});

describe("playbook command parsing", () => {
  it("parses leading slash and dollar playbook commands with trailing text", () => {
    expect(parsePlaybookCommand("/implement Fix #12")).toEqual({
      playbook: "implement",
      sigil: "/",
      command: "implement",
      rest: "Fix #12",
    });
    expect(parsePlaybookCommand("  $HERD-REVIEW   #45")).toEqual({
      playbook: "review",
      sigil: "$",
      command: "herd-review",
      rest: "#45",
    });
    expect(parsePlaybookCommand("/screenshots")).toEqual({
      playbook: "screenshots",
      sigil: "/",
      command: "screenshots",
      rest: "",
    });
    expect(parsePlaybookCommand("$coordinate\n\nBatch #1")).toEqual({
      playbook: "coordinate",
      sigil: "$",
      command: "coordinate",
      rest: "\n\nBatch #1",
    });
    expect(parsePlaybookCommand("$clean")).toEqual({
      playbook: "clean",
      sigil: "$",
      command: "clean",
      rest: "",
    });
    expect(parsePlaybookCommand("/implement\r\nLine 2")).toEqual({
      playbook: "implement",
      sigil: "/",
      command: "implement",
      rest: "\r\nLine 2",
    });
  });

  it("ignores non-matching prefixes, paths, and mid-message commands", () => {
    expect(parsePlaybookCommand("/implement-extra")).toBeNull();
    expect(parsePlaybookCommand("/implement/path")).toBeNull();
    expect(parsePlaybookCommand("/unknown arg")).toBeNull();
    expect(parsePlaybookCommand("Please run /implement #12")).toBeNull();
    expect(parsePlaybookCommand("Plain text")).toBeNull();
  });

  it("formats prepared prompts cleanly with empty, inline, and newline remainders", () => {
    const prepared = `Read ${IMPLEMENT_A} and follow it. `;
    expect(formatPreparedPlaybookCommand(prepared, "")).toBe(`Read ${IMPLEMENT_A} and follow it.`);
    expect(formatPreparedPlaybookCommand(prepared, "Fix #12")).toBe(
      `Read ${IMPLEMENT_A} and follow it. Fix #12`,
    );
    expect(formatPreparedPlaybookCommand(prepared, "\n\nFix #12")).toBe(
      `Read ${IMPLEMENT_A} and follow it.\n\nFix #12`,
    );
    expect(formatPreparedPlaybookCommand(prepared, "\r\nFix #12")).toBe(
      `Read ${IMPLEMENT_A} and follow it.\r\nFix #12`,
    );
  });
});
