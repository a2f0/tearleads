import { TreeCatchUpEventKind, TreeCatchUpStatus } from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../data/shared/rustClient";

/**
 * Whether the tree crawl an acknowledged connection owes has vouched for the
 * document lanes it was not served, backed by `tearleads-client`.
 */
export type TreeCatchUpState =
  | { readonly status: "none" }
  | { readonly status: "owed" }
  | { readonly status: "complete" }
  | { readonly status: "incomplete" };

export type TreeCatchUpEvent =
  | { readonly type: "owed" }
  | { readonly complete: boolean; readonly type: "settled" };

export const NO_TREE_CATCH_UP: TreeCatchUpState = { status: "none" };

function toProtoStatus(state: TreeCatchUpState): TreeCatchUpStatus {
  switch (state.status) {
    case "none":
      return TreeCatchUpStatus.NONE;
    case "owed":
      return TreeCatchUpStatus.OWED;
    case "complete":
      return TreeCatchUpStatus.COMPLETE;
    case "incomplete":
      return TreeCatchUpStatus.INCOMPLETE;
  }
}

export function transitionTreeCatchUp(
  state: TreeCatchUpState,
  event: TreeCatchUpEvent,
): TreeCatchUpState {
  const response = getRustSubsystemsClient().transitionTreeCatchUp({
    complete: event.type === "settled" ? event.complete : false,
    eventKind:
      event.type === "owed"
        ? TreeCatchUpEventKind.OWED
        : TreeCatchUpEventKind.SETTLED,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case TreeCatchUpStatus.NONE:
      return NO_TREE_CATCH_UP;
    case TreeCatchUpStatus.OWED:
      return { status: "owed" };
    case TreeCatchUpStatus.COMPLETE:
      return { status: "complete" };
    case TreeCatchUpStatus.INCOMPLETE:
      return { status: "incomplete" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected TreeCatchUpStatus: ${String(response.status)}`,
      );
  }
}
