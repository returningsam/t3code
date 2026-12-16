import { AgentRoutingRole } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { PLAYBOOKS } from "./registry.ts";

it("names only routing roles that delegate_task accepts", () => {
  // Prose that names a renamed role still type-checks, and delegate_task then rejects it.
  for (const playbook of Object.values(PLAYBOOKS)) {
    const named = [...playbook.text.matchAll(/`((?:implementer|reviewer)-[a-z]+)`/g)];
    expect(named).not.toHaveLength(0);
    for (const [, role] of named) expect(AgentRoutingRole.literals).toContain(role);
  }
});
