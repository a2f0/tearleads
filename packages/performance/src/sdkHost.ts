import {
  createMemoryBlobStore,
  Tearleads,
  type TearleadsOptions,
} from "@tearleads/client-sdk";
import type { ExecSqlClientLike } from "@tearleads/client-sdk/sqlite";
import { provisioningSpec } from "./provisioningSpec";

export function createSdkHost(
  origin: string,
  id: string,
  client: ExecSqlClientLike,
  options: Pick<
    TearleadsOptions,
    | "apiRequestMetrics"
    | "identityTrustDomain"
    | "logger"
    | "principalHistoryKeyProvider"
  > = {},
) {
  return new Tearleads({
    // Silent unless the probe listens for what the SDK logs.
    logger: { log: () => undefined, logError: () => undefined },
    ...options,
    apiBaseUrl: origin,
    database: { client, id },
    blobStoreFactory: () => createMemoryBlobStore(),
    identityProvisioning: "manual",
    provisionedSystemContainers: provisioningSpec,
  });
}
