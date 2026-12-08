import {
  OrgSyncPauseReadEventKind,
  OrgSyncPauseReadStatus,
} from "@tearleads/core";
import { getRustSyncClient } from "../shared/rustClient";

/**
 * The read of a scope's persisted organization sync pauses, backed by
 * `tearleads-client` (`ClientSyncService`).
 */
export type OrganizationSyncPauseRead =
  | { readonly status: "unread" }
  | {
      readonly status: "reading";
      readonly read: Promise<void>;
      /** The read before this one failed, so sync is still held. */
      readonly afterFailure: boolean;
    }
  | { readonly status: "read"; readonly read: Promise<void> }
  | { readonly status: "failed" };

export type OrganizationSyncPauseReadEvent =
  | { readonly type: "start"; readonly read: Promise<void> }
  | { readonly type: "succeed" }
  | { readonly type: "fail" };

export const UNREAD_ORGANIZATION_SYNC_PAUSES: OrganizationSyncPauseRead = {
  status: "unread",
};

/** Whether the pauses in memory may be stale because a read failed. */
export function organizationSyncPausesUnreadable(
  state: OrganizationSyncPauseRead,
): boolean {
  return (
    state.status === "failed" ||
    (state.status === "reading" && state.afterFailure)
  );
}

function toProtoReadStatus(state: OrganizationSyncPauseRead): {
  readonly status: OrgSyncPauseReadStatus;
  readonly afterFailure: boolean;
} {
  switch (state.status) {
    case "unread":
      return { afterFailure: false, status: OrgSyncPauseReadStatus.UNREAD };
    case "reading":
      return {
        afterFailure: state.afterFailure,
        status: OrgSyncPauseReadStatus.READING,
      };
    case "read":
      return { afterFailure: false, status: OrgSyncPauseReadStatus.READ };
    case "failed":
      return { afterFailure: false, status: OrgSyncPauseReadStatus.FAILED };
  }
}

function toProtoReadEvent(
  event: OrganizationSyncPauseReadEvent,
): OrgSyncPauseReadEventKind {
  switch (event.type) {
    case "start":
      return OrgSyncPauseReadEventKind.START;
    case "succeed":
      return OrgSyncPauseReadEventKind.SUCCEED;
    case "fail":
      return OrgSyncPauseReadEventKind.FAIL;
  }
}

export function transitionOrganizationSyncPauseRead(
  state: OrganizationSyncPauseRead,
  event: OrganizationSyncPauseReadEvent,
): OrganizationSyncPauseRead {
  const encoded = toProtoReadStatus(state);
  const response = getRustSyncClient().transitionOrgSyncPauseRead({
    afterFailure: encoded.afterFailure,
    eventKind: toProtoReadEvent(event),
    status: encoded.status,
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case OrgSyncPauseReadStatus.READING:
      if (event.type !== "start") return state;
      return {
        afterFailure: response.afterFailure,
        read: event.read,
        status: "reading",
      };
    case OrgSyncPauseReadStatus.READ:
      if (state.status !== "reading") return state;
      return { read: state.read, status: "read" };
    case OrgSyncPauseReadStatus.FAILED:
      return { status: "failed" };
    default:
      return UNREAD_ORGANIZATION_SYNC_PAUSES;
  }
}
