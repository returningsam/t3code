import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const refreshCountAtom = Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("pr-outcomes:refresh"));

export const prOutcomeReport = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:server:pr-outcome-report",
  tag: WS_METHODS.serverGetPrOutcomeReport,
  staleTimeMs: 30_000,
  idleTtlMs: 5 * 60_000,
  refreshTrigger: () => refreshCountAtom,
});

/** Reads every shown PR outcome report again. */
export function refreshPrOutcomeReports(): void {
  appAtomRegistry.update(refreshCountAtom, (count) => count + 1);
}
