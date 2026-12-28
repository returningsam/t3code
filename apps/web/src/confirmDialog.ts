import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts/ipc";
import type { ReactNode } from "react";

import { useThreadPopoutStore } from "./threadPopoutStore";

export type ConfirmDialogChoice = "confirm" | "alternative" | "cancel";

/** `alternative` adds a third button between Cancel and Confirm. */
export interface ConfirmDialogLabels {
  readonly confirm: string;
  readonly cancel: string;
  readonly alternative: string;
}

type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
};

type ConfirmDialogChoiceOptions = ConfirmDialogRequestOptions & {
  readonly labels?: ConfirmDialogLabels;
};

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly labels: ConfirmDialogLabels | undefined;
  readonly details: ReactNode;
};

type ConfirmDialogState =
  | { readonly status: "idle" }
  | (Confirmation & { readonly status: "confirming" | "closing" });

const idleState: ConfirmDialogState = { status: "idle" };

function createConfirmDialogQueue() {
  let state: ConfirmDialogState = idleState;
  const pending: Array<Confirmation & { resolve: (choice: ConfirmDialogChoice) => void }> = [];
  const listeners = new Set<() => void>();

  function publish(next: ConfirmDialogState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function showNext() {
    const next = pending[0];
    if (!next) return publish(idleState);
    const { message, variant, initialFocus, labels, details } = next;
    publish({ status: "confirming", message, variant, initialFocus, labels, details });
  }

  function reset() {
    listeners.clear();
    for (const confirmation of pending.splice(0)) confirmation.resolve("cancel");
    state = idleState;
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) reset();
      };
    },
    request(message: string, options?: ConfirmDialogChoiceOptions) {
      if (listeners.size === 0) return undefined;
      return new Promise<ConfirmDialogChoice>((resolve) => {
        pending.push({
          message,
          variant: options?.variant ?? "default",
          initialFocus: options?.initialFocus,
          labels: options?.labels,
          details: options?.details,
          resolve,
        });
        if (state.status === "idle") showNext();
      });
    },
    // A late click or animation callback must never answer the next question.
    respond(shown: ConfirmDialogState, choice: ConfirmDialogChoice) {
      if (state !== shown || state.status !== "confirming") return;
      pending.shift()?.resolve(choice);
      publish({ ...state, status: "closing" });
    },
    completeClose(shown: ConfirmDialogState) {
      if (state === shown && state.status === "closing") showNext();
    },
    reset,
  };
}

const mainQueue = createConfirmDialogQueue();
const popoutQueues = new WeakMap<Window, typeof mainQueue>();

/** Each window mounts its own host. Unmounting cancels its active and queued questions. */
export function confirmDialogsFor(view: Window) {
  if (view === globalThis.window) return mainQueue;
  let queue = popoutQueues.get(view);
  if (!queue) {
    queue = createConfirmDialogQueue();
    popoutQueues.set(view, queue);
  }
  return queue;
}

function workingWindow() {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  return popouts.find((popout) => popout.key === workingKey)?.window ?? globalThis.window;
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogRequestOptions,
  view = workingWindow(),
): Promise<boolean> | undefined {
  const choice = requestConfirmDialogChoice(message, options, view);
  return choice?.then((picked) => picked === "confirm");
}

/** Undefined means no themed host is available. */
export function requestConfirmDialogChoice(
  message: string,
  options?: ConfirmDialogChoiceOptions,
  view = workingWindow(),
): Promise<ConfirmDialogChoice> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view).request(message, options);
}

export function isConfirmDialogActive(): boolean {
  return confirmDialogsFor(workingWindow()).read().status !== "idle";
}

export const resetConfirmDialogForTests = mainQueue.reset;
