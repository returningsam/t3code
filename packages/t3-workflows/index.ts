// @effect-diagnostics-next-line nodeBuiltinImport:off -- a constant path, read before any Effect runs.
import * as NodePath from "node:path";

/**
 * The folder of workflow files the server ships as built-ins, loaded beside the user's own. The
 * server build copies it to `dist/workflows`, next to the bundle this module ends up in.
 */
export const builtInWorkflowsDirectory = NodePath.join(import.meta.dirname, "workflows");
