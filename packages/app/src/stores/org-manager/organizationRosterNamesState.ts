import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";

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

function holdsScope(
  state: OrganizationRosterNamesState,
  scopeKey: string,
): boolean {
  return state.status !== "inactive" && state.scopeKey === scopeKey;
}

/**
 * The one place the roster's load state changes. A reload within the scope
 * (a read-model revision or a changed profile document) keeps the roster on
 * screen until it lands, and a failed reload keeps it rather than dropping
 * every name.
 */
export function transitionOrganizationRosterNames(
  state: OrganizationRosterNamesState,
  event: OrganizationRosterNamesEvent,
): OrganizationRosterNamesState {
  switch (event.type) {
    case "scopeChanged":
      if (event.scopeKey === null) {
        return INACTIVE_ORGANIZATION_ROSTER_NAMES;
      }
      return holdsScope(state, event.scopeKey)
        ? state
        : { scopeKey: event.scopeKey, status: "loading" };
    case "loaded":
      if (!holdsScope(state, event.scopeKey)) {
        return state;
      }
      // No directory yet is still waiting for the read model, so a failure
      // that follows is reported rather than dropped as a reload's.
      return event.directory === null
        ? { scopeKey: event.scopeKey, status: "loading" }
        : {
            directory: event.directory,
            names: event.names,
            scopeKey: event.scopeKey,
            status: "ready",
          };
    case "failed":
      return state.status === "loading" && state.scopeKey === event.scopeKey
        ? { scopeKey: event.scopeKey, status: "failed" }
        : state;
  }
}
