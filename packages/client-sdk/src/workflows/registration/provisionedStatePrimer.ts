import type { ProvisionedContainerSeeder } from "./provisionedContainerSeeds";
import type { ProvisionedPrincipalHistoryPrimer } from "./provisionedPrincipalHistory";

/**
 * Seeds what a committed provisioning bootstrap already proves: the
 * destination roles of the containers it created and verified recovery
 * progress for its founding policy heads. Each part is bound to the
 * provisioning scope and leaves the online path when it fails.
 */
export type ProvisionedStatePrimer = (
  input: Parameters<ProvisionedContainerSeeder>[0] &
    Parameters<ProvisionedPrincipalHistoryPrimer>[0],
) => Promise<void>;
