import {
  isDatabaseUnavailableError,
  isProjectionVerificationCancelledError,
  type OrganizationMembership,
  type ReconciliationService,
} from "@tearleads/client-sdk";

interface CapturedError {
  readonly error: unknown;
}

export type SharedWithMeRefreshRunOutcome =
  | { readonly status: "succeeded" }
  | { readonly status: "aborted" }
  | { readonly status: "interrupted" }
  | { readonly error?: unknown; readonly status: "failed" };

function isIgnorableRefreshError(error: unknown): boolean {
  return (
    isDatabaseUnavailableError(error) ||
    isProjectionVerificationCancelledError(error)
  );
}

function classifyRefreshOutcome(input: {
  readonly aborted: boolean;
  readonly membershipsError: CapturedError | null;
  readonly membershipsFailed: boolean;
  readonly reconcileError: CapturedError | null;
  readonly sameScope: boolean;
}): SharedWithMeRefreshRunOutcome {
  if (input.aborted || !input.sameScope) {
    return { status: "aborted" };
  }
  const realError =
    (input.reconcileError &&
      !isIgnorableRefreshError(input.reconcileError.error) &&
      input.reconcileError) ||
    (input.membershipsError &&
      !isIgnorableRefreshError(input.membershipsError.error) &&
      input.membershipsError);
  if (realError) {
    return { error: realError.error, status: "failed" };
  }
  if (input.reconcileError || input.membershipsError) {
    return { status: "interrupted" };
  }
  return input.membershipsFailed
    ? { status: "failed" }
    : { status: "succeeded" };
}

async function runMembershipsStep(input: {
  readonly canReachServerAtEnd: () => boolean;
  readonly canReachServerAtStart: boolean;
  readonly refreshMemberships: () => Promise<OrganizationMembership[] | null>;
  readonly signal: AbortSignal;
}): Promise<{
  readonly error: CapturedError | null;
  readonly failed: boolean;
}> {
  try {
    const memberships = await input.refreshMemberships();
    const failed =
      memberships === null &&
      input.canReachServerAtStart &&
      input.canReachServerAtEnd() &&
      !input.signal.aborted;
    return { error: null, failed };
  } catch (error: unknown) {
    return { error: { error }, failed: false };
  }
}

async function runRootReconcileStep(input: {
  readonly isSameScope: () => boolean;
  readonly reconciler: Pick<
    ReconciliationService,
    "reconcileRootContainersNow"
  >;
  readonly signal: AbortSignal;
}): Promise<CapturedError | null> {
  if (input.signal.aborted || !input.isSameScope()) {
    return null;
  }
  try {
    await input.reconciler.reconcileRootContainersNow({
      freshListing: true,
      signal: input.signal,
    });
    return null;
  } catch (error: unknown) {
    return { error };
  }
}

/**
 * Executes one Shared with Me refresh: refreshes server-reported memberships
 * first (so cross-device pause/resume applies before container listing), then
 * re-lists root containers and newly discovered foreign metadata roots.
 */
export async function executeSharedWithMeRefresh(input: {
  readonly canReachServerAtEnd: () => boolean;
  readonly canReachServerAtStart: boolean;
  readonly isSameScope: () => boolean;
  readonly reconciler: Pick<
    ReconciliationService,
    "reconcileRootContainersNow"
  >;
  readonly refreshMemberships: () => Promise<OrganizationMembership[] | null>;
  readonly signal: AbortSignal;
}): Promise<SharedWithMeRefreshRunOutcome> {
  const memberships = await runMembershipsStep(input);
  const reconcileError = await runRootReconcileStep(input);
  return classifyRefreshOutcome({
    aborted: input.signal.aborted,
    membershipsError: memberships.error,
    membershipsFailed: memberships.failed,
    reconcileError,
    sameScope: input.isSameScope(),
  });
}
