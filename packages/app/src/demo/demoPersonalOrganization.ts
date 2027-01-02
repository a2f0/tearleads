import type { useTearleadsRuntime } from "../providers/sdk/TearleadsProvider";

/**
 * Whether the pane is in its personal organization, and whether it has what a
 * policy write there takes: an organization, a user and the identity's keys.
 */
export function demoPersonalOrganization({
  auth,
  crypto,
}: ReturnType<typeof useTearleadsRuntime>): {
  readonly canWrite: boolean;
  readonly isPersonalOrganization: boolean;
} {
  return {
    canWrite: Boolean(
      auth.organizationId &&
        auth.userId &&
        crypto.signingFingerprint &&
        crypto.signingKeyPair &&
        crypto.encapsulationKeyPair,
    ),
    isPersonalOrganization: Boolean(
      auth.organizationId && auth.organizationId === auth.defaultOrganizationId,
    ),
  };
}
