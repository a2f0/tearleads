import { chromeOwnsRouteBackedDetailBack } from "../../navigation/routeBackedDetailBack";
import type { OrgManagerView } from "./routes";

/** A drill-in surface whose way back the toolbar offers. */
export type OrgManagerDetail = "grant" | "group" | "policyVersion" | "user";

/**
 * Decides which org-manager detail, if any, the toolbar "Back" action leaves
 * for the current view + selection + host history.
 *
 * Roster selection is internal component state (not in the route), so
 * app-history back cannot restore the roster list — surface the toolbar back in
 * EVERY mode. Group, grant, and policy version selection live in the route, so
 * they follow {@link chromeOwnsRouteBackedDetailBack}: register only where the
 * host has no history entry to pop. Registering one where it does turns the
 * host's history pop into a route push, and Back then alternates between the
 * detail and its list forever instead of unwinding. A group's open policy
 * version steps back to the group first.
 */
export function resolveOrgManagerDetailBack({
  hasSelectedGrant,
  hasSelectedGroup,
  hasSelectedPolicyVersion,
  hasSelectedUser,
  historyCanGoBack,
  view,
}: {
  hasSelectedGrant: boolean;
  hasSelectedGroup: boolean;
  hasSelectedPolicyVersion: boolean;
  hasSelectedUser: boolean;
  historyCanGoBack: boolean;
  view: OrgManagerView;
}): OrgManagerDetail | null {
  if (view === "directory") {
    return hasSelectedUser ? "user" : null;
  }
  if (!chromeOwnsRouteBackedDetailBack({ historyCanGoBack })) {
    return null;
  }
  switch (view) {
    case "grants":
      return hasSelectedGrant ? "grant" : null;
    case "groups":
      if (!hasSelectedGroup) {
        return null;
      }
      return hasSelectedPolicyVersion ? "policyVersion" : "group";
    case "organization":
      return hasSelectedPolicyVersion ? "policyVersion" : null;
    case "billing":
    case "menu":
    case "usage":
      return null;
  }
}
