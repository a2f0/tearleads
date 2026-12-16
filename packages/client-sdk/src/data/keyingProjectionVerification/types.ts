import type {
  ReferencedPrincipalHead,
  VerifiedPrincipalPolicyCurrent,
  VerifiedPrincipalPolicySelection,
} from "@tearleads/crypto";
import type { ProjectionPolicyEvidenceResponse } from "@tearleads/validators/response";

export interface PrincipalPolicyResolveRequest {
  /** Reuse authenticated local ancestry before an authorized online recovery. */
  readonly preferLocalHistory?: boolean | undefined;
  /** One recovery view: the warmer's operation unless a caller supplies its own. */
  readonly recoveryBatch?: object | undefined;
  readonly organizationId: string;
  readonly reference: ReferencedPrincipalHead;
  readonly stillCurrent?: (() => boolean) | undefined;
}

export interface ResolvedPrincipalPolicyEvidence {
  readonly stillCurrent: () => boolean;
  readonly organizationId: string;
  readonly policy: VerifiedPrincipalPolicyCurrent;
  readonly dependencies: readonly VerifiedPrincipalPolicyCurrent[];
}

export interface ReferencedPrincipalPolicyWarmRequest {
  readonly organizationId: string;
  readonly references: readonly ReferencedPrincipalHead[];
  readonly stillCurrent?: (() => boolean) | undefined;
}

export interface ProjectionPolicyHistoryResolveRequest {
  /** Authenticate terminal evidence first; its consumer must validate durable currency. */
  readonly historicalProof?: boolean | undefined;
  readonly organizationId: string;
  readonly evidence: ProjectionPolicyEvidenceResponse;
  readonly references: readonly ReferencedPrincipalHead[];
  readonly stillCurrent?: (() => boolean) | undefined;
}

export interface ResolvedProjectionPolicyHistory {
  readonly policies: readonly VerifiedPrincipalPolicySelection[];
  readonly stillCurrent: () => boolean;
}

export type ReferencedPrincipalPolicyWarmer = ((
  input: ReferencedPrincipalPolicyWarmRequest,
) => Promise<void>) & {
  readonly resolveProjectionHistory?:
    | ((
        input: ProjectionPolicyHistoryResolveRequest,
      ) => Promise<ResolvedProjectionPolicyHistory>)
    | undefined;
  readonly resolveReference?:
    | ((
        input: PrincipalPolicyResolveRequest,
      ) => Promise<ResolvedPrincipalPolicyEvidence>)
    | undefined;
};

export class ProjectionVerificationCancelledError extends Error {
  constructor() {
    super("Projection verification generation expired");
    this.name = "ProjectionVerificationCancelledError";
  }
}

const projectionVerificationCancellation =
  new ProjectionVerificationCancelledError();

export function isProjectionVerificationCancelledError(
  error: unknown,
): error is ProjectionVerificationCancelledError {
  return error === projectionVerificationCancellation;
}

export function assertProjectionVerificationCurrent(
  stillCurrent: (() => boolean) | undefined,
): void {
  if (stillCurrent?.() === false) {
    throw projectionVerificationCancellation;
  }
}
