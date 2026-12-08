import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { OrgRosterNamesEventKind, OrgRosterNamesStatus } from "@tearleads/core";

export type OrganizationDirectory = OrganizationDirectoryAndGroups["directory"];

/**
 * The signed-in organization's roster and the roster profile names this device
 * can show for it. A scope is one domain scope, organization, and user; a load
 * names the scope it started for, so one that lands after the scope changed is
 * dropped.
 */
export type OrganizationRosterNamesState =
  /** Signed out, the local database is not ready, or the caller opted out. */
  | { readonly status: "inactive" }
  /**
   * Includes a load that found no directory for the organization yet: the
   * local projection still belongs to the previous one, just after switching,
   * until the read model catches up.
   */
  | { readonly scopeKey: string; readonly status: "loading" }
  /** The first load for the scope failed; nothing is known yet. */
  | { readonly scopeKey: string; readonly status: "failed" }
  | {
      readonly directory: OrganizationDirectory;
      readonly names: ReadonlyMap<string, string>;
      readonly scopeKey: string;
      readonly status: "ready";
    };

export type OrganizationRosterNamesEvent =
  | { readonly scopeKey: string | null; readonly type: "scopeChanged" }
  | {
      /** Null when the local projection belongs to another organization. */
      readonly directory: OrganizationDirectory | null;
      readonly names: ReadonlyMap<string, string>;
      readonly scopeKey: string;
      readonly type: "loaded";
    }
  | { readonly scopeKey: string; readonly type: "failed" };

export const INACTIVE_ORGANIZATION_ROSTER_NAMES: OrganizationRosterNamesState =
  { status: "inactive" };

function encodeRosterNamesStatus(
  state: OrganizationRosterNamesState,
): OrgRosterNamesStatus {
  switch (state.status) {
    case "inactive":
      return OrgRosterNamesStatus.INACTIVE;
    case "loading":
      return OrgRosterNamesStatus.LOADING;
    case "failed":
      return OrgRosterNamesStatus.FAILED;
    case "ready":
      return OrgRosterNamesStatus.READY;
  }
}

function encodeRosterNamesEventKind(
  event: OrganizationRosterNamesEvent,
): OrgRosterNamesEventKind {
  switch (event.type) {
    case "scopeChanged":
      return OrgRosterNamesEventKind.SCOPE_CHANGED;
    case "loaded":
      return OrgRosterNamesEventKind.LOADED;
    case "failed":
      return OrgRosterNamesEventKind.FAILED;
  }
}

/**
 * The one place the roster's load state changes, backed by
 * `tearleads-viewmodels`. A reload within the scope (a read-model revision or
 * a changed profile document) keeps the roster on screen until it lands, and a
 * failed reload keeps it rather than dropping every name.
 */
export function transitionOrganizationRosterNames(
  state: OrganizationRosterNamesState,
  event: OrganizationRosterNamesEvent,
): OrganizationRosterNamesState {
  const response =
    getRustSliceViewModelClient().transitionOrganizationRosterNames({
      currentScopeKey: state.status === "inactive" ? "" : state.scopeKey,
      eventHasDirectory: event.type === "loaded" && event.directory !== null,
      eventKind: encodeRosterNamesEventKind(event),
      eventScopeKey: event.scopeKey ?? undefined,
      status: encodeRosterNamesStatus(state),
    });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case OrgRosterNamesStatus.INACTIVE:
      return INACTIVE_ORGANIZATION_ROSTER_NAMES;
    case OrgRosterNamesStatus.LOADING:
      return { scopeKey: response.scopeKey, status: "loading" };
    case OrgRosterNamesStatus.FAILED:
      return { scopeKey: response.scopeKey, status: "failed" };
    case OrgRosterNamesStatus.READY:
      if (
        !response.useEventPayload ||
        event.type !== "loaded" ||
        event.directory === null
      ) {
        throw new Error("Organization roster names ready missing directory");
      }
      return {
        directory: event.directory,
        names: event.names,
        scopeKey: response.scopeKey,
        status: "ready",
      };
    default:
      throw new Error(
        `Unexpected organization roster names status: ${response.status}`,
      );
  }
}
