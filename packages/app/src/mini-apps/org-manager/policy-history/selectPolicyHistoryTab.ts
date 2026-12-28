import type { OpenPolicyHistoryRoute } from "../hooks/useOrgManagerRoute";
import type { OrgManagerPolicyHistoryRoute } from "../routes";

/**
 * Moves a page's tabs onto its policy history, or off it. Back leaves the page
 * instead of retracing its tabs, so a switch replaces the route; one that
 * leaves an open version is a step of its own, which Back returns from.
 */
export function selectPolicyHistoryTab(input: {
  readonly openPolicyHistoryRoute: OpenPolicyHistoryRoute;
  readonly policyHistoryRoute: OrgManagerPolicyHistoryRoute | null;
  readonly selected: boolean;
}): void {
  const { openPolicyHistoryRoute, policyHistoryRoute, selected } = input;
  if (!selected && !policyHistoryRoute) {
    return;
  }
  openPolicyHistoryRoute(selected ? { stateHash: null } : null, {
    replace: !policyHistoryRoute?.stateHash,
  });
}
