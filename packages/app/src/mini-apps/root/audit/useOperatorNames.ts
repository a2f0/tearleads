import { useMemo } from "react";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { OrganizationRosterNamesState } from "../../../stores/org-manager/organizationRosterNamesState";
import { useOrganizationRosterNames } from "../../../stores/org-manager/useOrganizationRosterNames";

/**
 * Which names the audit trail can show. Root is administration of the
 * operator organization, and its administrators can read its roster
 * profiles, so while it is the signed-in organization the console names every
 * operator, and any other member an event targets, from them. The server
 * cannot: roster profiles are end-to-end encrypted.
 */
export type OperatorNames =
  /** No listing has named an operator organization yet. */
  | { readonly status: "unknown" }
  /** Signed in to an organization other than the operator organization. */
  | { readonly status: "otherOrganization" }
  | { readonly status: "loading" }
  /** The operator organization's roster could not be read on this device. */
  | { readonly status: "failed" }
  | { readonly names: ReadonlyMap<string, string>; readonly status: "named" };

export function describeOperatorNames(input: {
  readonly operatorOrganizationId: string | null;
  readonly roster: OrganizationRosterNamesState;
  readonly signedInOrganizationId: string | null;
}): OperatorNames {
  if (input.operatorOrganizationId === null) {
    return { status: "unknown" };
  }
  if (input.signedInOrganizationId !== input.operatorOrganizationId) {
    return { status: "otherOrganization" };
  }
  switch (input.roster.status) {
    case "ready":
      // A projection of another organization (just after switching) has
      // not caught up to the operator organization's roster yet.
      return input.roster.directory === null
        ? { status: "loading" }
        : { names: input.roster.names, status: "named" };
    case "failed":
      return { status: "failed" };
    case "inactive":
    case "loading":
      return { status: "loading" };
  }
}

/** The names for `operatorOrganizationId`, the one the audit listing named. */
export function useOperatorNames(
  operatorOrganizationId: string | null,
): OperatorNames {
  const signedInOrganizationId = useTearleadsRuntime().auth.organizationId;
  const roster = useOrganizationRosterNames({
    enabled:
      operatorOrganizationId !== null &&
      signedInOrganizationId === operatorOrganizationId,
    failureMessage: "Failed to load the operator organization's roster",
  });
  return useMemo(
    () =>
      describeOperatorNames({
        operatorOrganizationId,
        roster,
        signedInOrganizationId,
      }),
    [operatorOrganizationId, roster, signedInOrganizationId],
  );
}
