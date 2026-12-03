import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";

/**
 * Reads a group's members from the locally projected organization read model,
 * reconciling once on a local cache miss. Callers that need the latest server
 * state after external changes should reconcile first via
 * `loadDirectoryAndGroups`.
 */
export async function loadOrganizationGroupMembers(input: {
  readonly groupId: string;
  readonly readModelCoordinator: OrganizationReadModelCoordinator;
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

  const local = await input.readModelCoordinator.loadLocalGroupMembers(
    input.groupId,
    organizationId,
  );
  if (local !== null) {
    return local;
  }

  try {
    await runWithSecurityIncidentReporting(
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
