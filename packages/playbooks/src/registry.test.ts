import { AgentRoutingRole } from "@t3tools/contracts";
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
  expect(playbook.text).toContain("explicit user confirmation");
  expect(playbook.text).toContain("<container>/t3.json");
  expect(playbook.text).not.toContain("wt shots-");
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
