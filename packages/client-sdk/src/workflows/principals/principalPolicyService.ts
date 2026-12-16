import { rethrowKeyingVerificationError } from "../../data/keyingProjectionVerification/error";
import {
  assertProjectionVerificationCurrent,
  isProjectionVerificationCancelledError,
  type ReferencedPrincipalPolicyWarmer,
} from "../../data/keyingProjectionVerification/types";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { errorMessage } from "../../data/shared/errorMessage";
import {
  createGroupPagePrefetchController,
  isOrganizationPolicyColdInSqlite,
} from "./principalPolicyGroupPrefetch";
import {
  createPrincipalPolicyCurrentResolver,
  type PrincipalPolicyCollaborators,
  type PrincipalPolicyCurrentResolver,
  type ResolvedPrincipalPolicyCurrent,
} from "./runtimePolicyRecovery";
import { createProjectionPolicyHistoryResolver } from "./runtimeProjectionPolicyRecovery";

type PolicyResolver = NonNullable<
  ReferencedPrincipalPolicyWarmer["resolveReference"]
>;

/**
 * The token of one reconciliation pass or user workflow. Every warmer created
 * with it shares one authenticated directory view, discovered once; the view
 * dies with the token, an organization hint, a durable pin past it, or the end
 * of its producing lease. Mint one at the pass or workflow root.
 */
export type PrincipalPolicyOperation = object;

function createPrincipalPolicyOperation(): PrincipalPolicyOperation {
  return {};
}

export interface PrincipalPolicyWarmerOptions {
  readonly preferLocalCurrent?: boolean;
  readonly operation?: PrincipalPolicyOperation | undefined;
}

/**
 * Principal Policy: recovers, verifies, and prefetches the principal policy
 * evidence that projections cite. One instance binds one runtime snapshot's
 * API client, executor, online state, reporter, logger, trusted-identity
 * resolver, and the history-protection lease that snapshot bound; every view
 * derived from the snapshot shares it. The collaborators sit in a private
 * field, so a public runtime view carrying the service exposes no custody.
 */
export class PrincipalPolicyService {
  readonly #policies: PrincipalPolicyCollaborators;

  constructor(collaborators: PrincipalPolicyCollaborators) {
    this.#policies = collaborators;
  }

  /** Undefined without history custody or a paged history reader. */
  createCurrentPolicyResolver(): PrincipalPolicyCurrentResolver | undefined {
    return createPrincipalPolicyCurrentResolver(this.#policies);
  }

  /** Undefined without history custody or a projection history reader. */
  createProjectionHistoryResolver(): ReferencedPrincipalPolicyWarmer["resolveProjectionHistory"] {
    return createProjectionPolicyHistoryResolver(this.#policies);
  }

  /**
   * One warmer serves one workflow operation: either the `operation` its root
   * minted, or a fresh one of its own. Its projection collections share one
   * authenticated directory view per operation. Prefetch is best-effort; exact
   * resolution still rejects unavailable evidence.
   */
  createWarmer(
    options: PrincipalPolicyWarmerOptions = {},
  ): ReferencedPrincipalPolicyWarmer {
    const groupPrefetch = createGroupPagePrefetchController(
      this.#policies.apiClient,
    );
    const policies: PrincipalPolicyCollaborators = {
      ...this.#policies,
      apiClient: groupPrefetch.apiClient,
    };
    const resolve = createPrincipalPolicyCurrentResolver(policies);
    const operation = options.operation ?? createPrincipalPolicyOperation();
    const resolveCurrent = async (
      input: Parameters<PolicyResolver>[0],
    ): Promise<ResolvedPrincipalPolicyCurrent> => {
      if (!resolve)
        throw new ProjectionDependencyUnavailableError(
          "Principal policies require private paged recovery",
        );
      return resolve({
        ...input,
        recoveryBatch: input.recoveryBatch ?? operation,
        preferLocalCurrent: options.preferLocalCurrent,
      });
    };
    const resolveReference: PolicyResolver = resolveCurrent;
    return Object.assign(
      (input: Parameters<ReferencedPrincipalPolicyWarmer>[0]) =>
        prefetchReferences(policies, resolveCurrent, groupPrefetch, input),
      {
        resolveReference,
        resolveProjectionHistory: this.createProjectionHistoryResolver(),
      },
    );
  }
}

type PrefetchCurrentResolver = (
  input: Parameters<PolicyResolver>[0],
) => Promise<ResolvedPrincipalPolicyCurrent>;

async function resolveSinglePrefetchReference(
  policies: PrincipalPolicyCollaborators,
  resolve: PrefetchCurrentResolver,
  input: Parameters<ReferencedPrincipalPolicyWarmer>[0],
  reference: Parameters<ReferencedPrincipalPolicyWarmer>[0]["references"][number],
) {
  try {
    assertProjectionVerificationCurrent(input.stillCurrent);
    const resolved = await resolve({ ...input, reference });
    assertProjectionVerificationCurrent(resolved.stillCurrent);
    return resolved;
  } catch (error) {
    if (isProjectionVerificationCancelledError(error)) return "cancelled";
    // Recovery already reports signature/authority failures. Keep them fatal.
    rethrowKeyingVerificationError(error);
    policies.util.log?.(
      `Principal policy prefetch: ${reference.principalId}: ${errorMessage(error)}`,
    );
    return null;
  }
}

async function prefetchReferences(
  policies: PrincipalPolicyCollaborators,
  resolve: PrefetchCurrentResolver,
  groupPrefetch: ReturnType<typeof createGroupPagePrefetchController>,
  input: Parameters<ReferencedPrincipalPolicyWarmer>[0],
): Promise<void> {
  const orgRefs = input.references.filter(
    (ref) => ref.principalType === "organization",
  );
  const groupRefs = input.references.filter(
    (ref) => ref.principalType === "group",
  );
  let shouldPrefetchColdGroups = false;
  if (
    policies.state?.online !== false &&
    orgRefs.length > 0 &&
    groupRefs.length >= 2
  ) {
    try {
      shouldPrefetchColdGroups = await isOrganizationPolicyColdInSqlite(
        policies.infra.execSql,
        input.organizationId,
      );
    } catch (error) {
      policies.util.log?.(
        `Principal policy cold check: ${input.organizationId}: ${errorMessage(error)}`,
      );
    }
  }
  const ordered =
    orgRefs.length > 0 && groupRefs.length > 0
      ? [...orgRefs, ...groupRefs]
      : input.references;
  try {
    for (const reference of ordered) {
      const resolved = await resolveSinglePrefetchReference(
        policies,
        resolve,
        input,
        reference,
      );
      if (resolved === "cancelled") return;
      if (
        shouldPrefetchColdGroups &&
        resolved &&
        reference.principalType === "organization"
      ) {
        groupPrefetch.prefetchVerifiedColdGroups(
          resolved.current,
          groupRefs,
          input.stillCurrent,
        );
      }
    }
  } finally {
    groupPrefetch.cleanup();
  }
}
