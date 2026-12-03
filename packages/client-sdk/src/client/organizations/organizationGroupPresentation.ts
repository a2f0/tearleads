import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";

/**
 * Reads a group's members from the organization read model. By default,
 * reconciles the read model first so security-sensitive callers see current
 * server memberships (returning `null` if reconciliation fails or cannot run);
 * pass `reconcile: false` only right after an explicit reconcile of the same
 * organization.
 */
export async function loadOrganizationGroupMembers(input: {
  readonly groupId: string;
  readonly readModelCoordinator: OrganizationReadModelCoordinator;
  readonly reconcile?: boolean | undefined;
  readonly runtime: InternalWorkflowRuntimeInput;
}) {
  const organizationId = input.runtime.auth.organizationId;
  if (
    !input.runtime.auth.isAuthenticated ||
    !organizationId ||
    input.groupId.length === 0
  ) {
    return null;
  }

  if (input.reconcile !== false) {
    let reconciled: Awaited<
      ReturnType<OrganizationReadModelCoordinator["reconcile"]>
    >;
    try {
      reconciled = await runWithSecurityIncidentReporting(
        input.runtime.util.reportSecurityIncident,
        {
          objectId: organizationId,
          objectKind: "principal",
          operation: "organization.read_model.reconcile",
          organizationId,
        },
        () => input.readModelCoordinator.reconcile(organizationId),
      );
    } catch {
      return null;
    }
    if (reconciled === undefined) {
      return null;
    }
  }
  return input.readModelCoordinator.loadLocalGroupMembers(
    input.groupId,
    organizationId,
  );
}

export async function loadOrganizationGroupPresentationDetails(input: {
  readonly groupId: string;
  readonly beforeVersion?: number | undefined;
  readonly readModelCoordinator: OrganizationReadModelCoordinator;
  readonly runtime: InternalWorkflowRuntimeInput;
}) {
  const organizationId = input.runtime.auth.organizationId;
  if (
    !input.runtime.auth.isAuthenticated ||
    !organizationId ||
    input.groupId.length === 0
  ) {
    return {
      members: null,
      policyHistory: null,
    };
  }

  const [members, policyHistory] = await Promise.all([
    input.beforeVersion === undefined
      ? input.readModelCoordinator.loadLocalGroupMembers(
          input.groupId,
          organizationId,
        )
      : Promise.resolve(null),
    input.readModelCoordinator
      .loadGroupPolicyHistory(
        input.groupId,
        organizationId,
        input.beforeVersion,
      )
      .catch((error: unknown) => {
        // Missing history must not hide the independent member projection.
        // Older-page failures remain explicit so the caller can retry them.
        if (
          input.beforeVersion === undefined &&
          error instanceof ProjectionDependencyUnavailableError
        ) {
          input.runtime.util.logError("Group history is unavailable", error);
          return null;
        }
        throw error;
      }),
  ]);
  return { members, policyHistory };
}
