import { SharedRefreshEventKind, SharedRefreshStatus } from "@tearleads/core";
import { getReconciliationSyncClient } from "./rustSyncClient";

/**
 * One shared refresh's lifecycle, backed by `tearleads-client`
 * (`ClientSyncService.TransitionSharedRefresh`).
 */
export type SharedRefreshState =
  | { readonly status: "queued"; readonly waiters: number }
  | { readonly status: "running"; readonly waiters: number }
  | { readonly status: "stopping" }
  | { readonly status: "settled" };

export type SharedRefreshEvent =
  | { readonly type: "joined" }
  | { readonly type: "withdrew" }
  | { readonly type: "started" }
  | { readonly type: "settled" };

export const QUEUED_SHARED_REFRESH: SharedRefreshState = {
  status: "queued",
  waiters: 0,
};

function toProtoStatus(state: SharedRefreshState): SharedRefreshStatus {
  switch (state.status) {
    case "queued":
      return SharedRefreshStatus.QUEUED;
    case "running":
      return SharedRefreshStatus.RUNNING;
    case "stopping":
      return SharedRefreshStatus.STOPPING;
    case "settled":
      return SharedRefreshStatus.SETTLED;
  }
}

function toProtoEvent(event: SharedRefreshEvent): SharedRefreshEventKind {
  switch (event.type) {
    case "joined":
      return SharedRefreshEventKind.JOINED;
    case "withdrew":
      return SharedRefreshEventKind.WITHDREW;
    case "started":
      return SharedRefreshEventKind.STARTED;
    case "settled":
      return SharedRefreshEventKind.SETTLED;
  }
}

export function transitionSharedRefresh(
  state: SharedRefreshState,
  event: SharedRefreshEvent,
): SharedRefreshState {
  const currentStatus = toProtoStatus(state);
  const waiters =
    state.status === "queued" || state.status === "running" ? state.waiters : 0;
  const response = getReconciliationSyncClient().transitionSharedRefresh({
    eventKind: toProtoEvent(event),
    status: currentStatus,
    waiters,
  });
  if (response.status === currentStatus && response.waiters === waiters) {
    return state;
  }
  switch (response.status) {
    case SharedRefreshStatus.QUEUED:
      return { status: "queued", waiters: response.waiters };
    case SharedRefreshStatus.RUNNING:
      return { status: "running", waiters: response.waiters };
    case SharedRefreshStatus.STOPPING:
      return { status: "stopping" };
    default:
      return { status: "settled" };
  }
}
