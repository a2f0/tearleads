import {
  OrgSyncPauseEntryStatus,
  OrgSyncPauseMapEventKind,
} from "@tearleads/core";
import { getRustSyncClient } from "../shared/rustClient";

/**
 * Per-organization pause / resume-catch-up state backed by `tearleads-client`
 * (`ClientSyncService`). Organizations absent from the map are actively syncing
 * with no owed reset crawl; paused and resume-owed states are disjoint.
 */
export type OrganizationSyncPauseEntryState =
  | { readonly status: "paused" }
  | { readonly status: "resumeOwed"; readonly nonce: string };

export type OrganizationSyncPauseMap = ReadonlyMap<
  string,
  OrganizationSyncPauseEntryState
>;

export type OrganizationSyncPauseEvent =
  | {
      readonly type: "loaded";
      readonly paused: ReadonlySet<string>;
      readonly resumeResets: ReadonlyMap<string, string>;
    }
  | {
      readonly type: "replaced";
      readonly paused: readonly string[];
      readonly resumed: readonly {
        readonly organizationId: string;
        readonly resumeNonce: string;
      }[];
    }
  | {
      readonly type: "cleared";
      readonly expectedResets: ReadonlyMap<string, string>;
    };

export const EMPTY_ORGANIZATION_SYNC_PAUSE_MAP: OrganizationSyncPauseMap =
  new Map();

function encodeEntries(state: OrganizationSyncPauseMap) {
  const entries = [];
  for (const [organizationId, entry] of state) {
    entries.push(
      entry.status === "paused"
        ? {
            nonce: "",
            organizationId,
            status: OrgSyncPauseEntryStatus.PAUSED,
          }
        : {
            nonce: entry.nonce,
            organizationId,
            status: OrgSyncPauseEntryStatus.RESUME_OWED,
          },
    );
  }
  return entries;
}

function encodeMapEvent(event: OrganizationSyncPauseEvent) {
  switch (event.type) {
    case "loaded":
      return {
        eventKind: OrgSyncPauseMapEventKind.LOADED,
        pausedOrganizationIds: [...event.paused],
        resumeNonces: [...event.resumeResets.entries()].map(
          ([organizationId, nonce]) => ({ nonce, organizationId }),
        ),
      };
    case "replaced":
      return {
        eventKind: OrgSyncPauseMapEventKind.REPLACED,
        pausedOrganizationIds: [...event.paused],
        resumeNonces: event.resumed.map(({ organizationId, resumeNonce }) => ({
          nonce: resumeNonce,
          organizationId,
        })),
      };
    case "cleared":
      return {
        eventKind: OrgSyncPauseMapEventKind.CLEARED,
        pausedOrganizationIds: [],
        resumeNonces: [...event.expectedResets.entries()].map(
          ([organizationId, nonce]) => ({ nonce, organizationId }),
        ),
      };
  }
}

export function transitionOrganizationSyncPauseMap(
  state: OrganizationSyncPauseMap,
  event: OrganizationSyncPauseEvent,
): OrganizationSyncPauseMap {
  const encoded = encodeMapEvent(event);
  const response = getRustSyncClient().transitionOrgSyncPauseMap({
    entries: encodeEntries(state),
    eventKind: encoded.eventKind,
    pausedOrganizationIds: encoded.pausedOrganizationIds,
    resumeNonces: encoded.resumeNonces,
  });
  const next = new Map<string, OrganizationSyncPauseEntryState>();
  for (const entry of response.entries) {
    if (entry.status === OrgSyncPauseEntryStatus.PAUSED) {
      next.set(entry.organizationId, { status: "paused" });
    } else if (entry.status === OrgSyncPauseEntryStatus.RESUME_OWED) {
      next.set(entry.organizationId, {
        nonce: entry.nonce,
        status: "resumeOwed",
      });
    }
  }
  return next;
}

export function selectPausedOrganizationIds(
  state: OrganizationSyncPauseMap,
): ReadonlySet<string> {
  const paused = new Set<string>();
  for (const [organizationId, entry] of state) {
    if (entry.status === "paused") paused.add(organizationId);
  }
  return paused;
}

export function selectPendingResumeResets(
  state: OrganizationSyncPauseMap,
): ReadonlyMap<string, string> {
  const resets = new Map<string, string>();
  for (const [organizationId, entry] of state) {
    if (entry.status === "resumeOwed") resets.set(organizationId, entry.nonce);
  }
  return resets;
}
