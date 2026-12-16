import type { AuthoredPrincipalMutation } from "../../../data/principals/principalMutationJournal";

export interface PrincipalMutationRecoveryApi {
  readonly readPendingPrincipalMutation: (
    organizationId: string,
  ) => Promise<AuthoredPrincipalMutation | null>;
  readonly recoverPendingPrincipalMutation: (
    organizationId: string,
  ) => Promise<void>;
  readonly abandonPendingPrincipalMutation: (
    organizationId: string,
    mutation: AuthoredPrincipalMutation,
    acknowledgeUnknownOutcome: true,
  ) => Promise<boolean>;
  readonly discardUnreadablePrincipalMutation: (
    organizationId: string,
    recordId: string,
    acknowledgeUnknownOutcome: true,
  ) => Promise<boolean>;
}
