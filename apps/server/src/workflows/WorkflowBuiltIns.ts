// Built-in workflow files come with the server and load beside the folder's own. A file in the
// folder that defines a workflow of the same name overrides it: only the folder's runs.
import type { WorkflowDefinition } from "./workflow.ts";

/** How a built-in file is named among the definition files. A file in the folder never is. */
export const BUILT_IN = "built-in/";

export const isBuiltIn = (name: string) => name.startsWith(BUILT_IN);

type Files = ReadonlyMap<string, ReadonlyArray<WorkflowDefinition>>;

/** The files in the folder that define each workflow name, in the folder's order. */
const ownNames = (files: Files) => {
  const own = new Map<string, Array<string>>();
  for (const [name, definitions] of [...files].toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (isBuiltIn(name)) continue;
    for (const workflow of new Set(definitions.map((definition) => definition.name))) {
      own.set(workflow, [...(own.get(workflow) ?? []), name]);
    }
  }
  return own;
};

/** The files as they run: built-in ones without the workflows the folder overrides. */
export const withoutOverridden = (files: Files): Files => {
  const own = ownNames(files);
  return new Map(
    [...files].map(([name, definitions]) => [
      name,
      isBuiltIn(name) ? definitions.filter((definition) => !own.has(definition.name)) : definitions,
    ]),
  );
};

/** Each workflow of these built-in definitions that a file in `files` overrides, with that file. */
export const overriddenBy = (definitions: ReadonlyArray<WorkflowDefinition>, files: Files) => {
  const own = ownNames(files);
  return [...new Set(definitions.map((definition) => definition.name))].flatMap((workflow) =>
    (own.get(workflow) ?? []).map((file) => ({ workflow, file })),
  );
};

/**
 * `before`, with what the files in the folder override in `files` counted as theirs too, so a
 * run that still needs an overridden version holds back the files that override it.
 */
export const blamed = (before: Files, files: Files): Files => {
  const own = ownNames(files);
  const next = new Map(before);
  for (const [name, definitions] of before) {
    if (!isBuiltIn(name)) continue;
    for (const definition of definitions) {
      for (const file of own.get(definition.name) ?? []) {
        next.set(file, [...(next.get(file) ?? []), definition]);
      }
    }
  }
  return next;
};
