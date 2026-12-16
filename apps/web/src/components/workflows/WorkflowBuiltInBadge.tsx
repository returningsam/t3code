import { T } from "gt-react";

import { Badge } from "../ui/badge";

/** Marks a workflow, or a workflow file, that comes with T3 Code. */
export function WorkflowBuiltInBadge() {
  return (
    <Badge size="sm" variant="secondary">
      <T context="badge on a workflow that comes with T3 Code">Built-in</T>
    </Badge>
  );
}
