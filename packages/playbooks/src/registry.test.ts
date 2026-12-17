import { AgentRoutingRole, MAX_PLAYBOOK_INSTRUCTIONS_LENGTH } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { PLAYBOOKS } from "./registry.ts";

it("names only routing roles that delegate_task accepts", () => {
  // Prose that names a renamed role still type-checks, and delegate_task then rejects it.
  for (const playbook of Object.values(PLAYBOOKS)) {
    const named = [...playbook.text.matchAll(/`((?:implementer|reviewer)-[a-z]+)`/g)];
    if (playbook.id === "implement" || playbook.id === "review") {
      expect(named).not.toHaveLength(0);
    }
    for (const [, role] of named) expect(AgentRoutingRole.literals).toContain(role);
  }
});

it("registers the screenshots playbook with required guardrails", () => {
  const playbook = PLAYBOOKS.screenshots;
  expect(playbook.id).toBe("screenshots");
  expect(playbook.command).toBe("screenshots");
  expect(playbook.fileName).toBe("screenshots-playbook.md");
  expect(playbook.text).toContain("t3 screenshots capture");
  expect(playbook.text).toContain("t3 screenshots diff");
  expect(playbook.text).toContain("t3 screenshots attach");
  expect(playbook.text).toContain("t3 screenshots down");
  expect(playbook.text).toContain("--use-mock-keychain");
  expect(playbook.text).toContain("t3 screenshots setup");
  expect(playbook.text).toContain("Screenshot generator: <name>");
  expect(playbook.text).toContain("t3_queue");
  expect(playbook.text).not.toContain("explicit user confirmation");
  expect(playbook.text).toContain("<container>/t3.json");
  expect(playbook.text).not.toContain("wt shots-");
});

it("fits every built-in playbook within the editable instructions limit", () => {
  for (const playbook of Object.values(PLAYBOOKS)) {
    expect(
      playbook.text.length,
      `${playbook.id} exceeds max instructions length`,
    ).toBeLessThanOrEqual(MAX_PLAYBOOK_INSTRUCTIONS_LENGTH);
  }
});

it("registers the coordinate playbook with T3 Code tool wiring", () => {
  const playbook = PLAYBOOKS.coordinate;
  expect(playbook.id).toBe("coordinate");
  expect(playbook.command).toBe("coordinate");
  expect(playbook.fileName).toBe("coordinate-playbook.md");
  expect(playbook.text).toContain("t3_thread_launch");
  expect(playbook.text).toContain("t3_thread_send");
  expect(playbook.text).toContain("watch_pull_request");
  expect(playbook.text).toContain("schedule_task");
  expect(playbook.text).toContain("record_pr_outcome");
  expect(playbook.text).toContain("orchestrator_capabilities");
  expect(playbook.text).toContain("<container>/.coordinator/");
  expect(playbook.text).toContain("Coordinate settings");
  expect(playbook.text).not.toContain("/pr-tracker");
});

it("includes coordinated run overrides and outcome logging in implement and review playbooks", () => {
  expect(PLAYBOOKS.implement.text).toContain("## Coordinated runs");
  expect(PLAYBOOKS.implement.text).toContain("Coordinator moved:");
  expect(PLAYBOOKS.implement.text).toContain("Feedback, no screenshot run:");
  expect(PLAYBOOKS.implement.text).toContain("for one fix round only");
  expect(PLAYBOOKS.implement.text).toContain("record_pr_outcome");
  expect(PLAYBOOKS.review.text).toContain("record_pr_outcome");
});

it("does not reference retired wt plugin commands", () => {
  const retiredReferences = [
    "wt heavy",
    "/wt:",
    "wt track",
    "wt metrics",
    "wt gc",
    "wt new",
    "wt rm",
  ];
  for (const playbook of Object.values(PLAYBOOKS)) {
    for (const ref of retiredReferences) {
      expect(playbook.text, `${playbook.id} should not reference ${ref}`).not.toContain(ref);
    }
  }
});
