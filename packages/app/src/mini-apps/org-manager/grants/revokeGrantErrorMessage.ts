import {
  type OrganizationContainerGrant,
  type OrganizationDirectory,
  type OrganizationGroupSummary,
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
  UnreadablePrincipalMutationError,
} from "@tearleads/client-sdk";
import { EngineRemoteWorkflowError } from "@tearleads/client-sdk/engine-workflows";
import { groupSignedName } from "../labels";

interface RevokeGrantErrorContext {
  readonly currentUserId?: string | null | undefined;
  readonly directory?: Pick<OrganizationDirectory, "users"> | null | undefined;
  readonly groups?:
    | ReadonlyArray<
        Pick<OrganizationGroupSummary, "groupId" | "name" | "nameUnreadable">
      >
    | undefined;
  readonly profileDisplayNamesByUserId?:
    | ReadonlyMap<string, string>
    | undefined;
}

type RevokeGrantTarget = Pick<
  OrganizationContainerGrant,
  "groupId" | "groupName" | "subjectId" | "subjectType" | "userId"
>;

function isPolicyJournalError(
  error: unknown,
): error is
  | PendingPrincipalMutationError
  | PrincipalMutationOutcomeUnknownError
  | UnreadablePrincipalMutationError {
  return (
    error instanceof PendingPrincipalMutationError ||
    error instanceof PrincipalMutationOutcomeUnknownError ||
    error instanceof UnreadablePrincipalMutationError
  );
}

function serverMayHaveCommitted(error: unknown): boolean {
  return (
    error instanceof EngineRemoteWorkflowError && error.serverMayHaveCommitted
  );
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function resolveGroupGrantTargetName(
  grant: Pick<RevokeGrantTarget, "groupId" | "groupName" | "subjectId">,
  groups: RevokeGrantErrorContext["groups"],
): string | null {
  const groupId = grant.groupId ?? grant.subjectId;
  const group = groups?.find((candidate) => candidate.groupId === groupId);
  if (group) {
    const signedName = nonEmptyTrimmed(groupSignedName(group));
    if (signedName) {
      return signedName;
    }
    if (group.nameUnreadable) {
      return null;
    }
  }
  return nonEmptyTrimmed(grant.groupName);
}

function resolveUserGrantSubject(
  grant: Pick<RevokeGrantTarget, "subjectId" | "userId">,
  context: RevokeGrantErrorContext,
): { readonly isSelf: boolean; readonly name: string | null } {
  const userId = grant.userId ?? grant.subjectId;
  const displayName = nonEmptyTrimmed(
    context.profileDisplayNamesByUserId?.get(userId),
  );
  if (displayName) {
    return { isSelf: false, name: displayName };
  }
  const isSelf =
    (context.currentUserId != null && context.currentUserId === userId) ||
    context.directory?.users.some(
      (user) => user.userId === userId && user.isSelf,
    ) === true;
  return { isSelf, name: null };
}

/**
 * Formats the error shown when revoking a folder grant fails so the user
 * knows whether access definitely remains or may still remain, while
 * preserving policy-journal errors whose recovery lives in the journal banner.
 */
export function formatRevokeGrantError(
  grant: RevokeGrantTarget,
  context: RevokeGrantErrorContext = {},
  error?: unknown,
): string {
  if (isPolicyJournalError(error)) {
    return error.message;
  }

  const uncertain = serverMayHaveCommitted(error);
  const suffix = uncertain
    ? "may still have access to this folder. Refresh to check, or try again."
    : "still has access to this folder. Try again.";

  if (grant.subjectType === "group") {
    const target =
      resolveGroupGrantTargetName(grant, context.groups) ?? "This group";
    return `${target} ${suffix}`;
  }

  const user = resolveUserGrantSubject(grant, context);
  if (user.name) {
    return `${user.name} ${suffix}`;
  }
  if (user.isSelf) {
    return uncertain
      ? "You may still have access to this folder. Refresh to check, or try again."
      : "You still have access to this folder. Try again.";
  }
  return `This person ${suffix}`;
}
