import type {
  ApiClient,
  ApiNetworkFailureDetails,
} from "@tearleads/api-client";
import { heldDirectoryCitations } from "../../data/persistence/principalPolicy/heldOrganizationDirectories";
import { createVerifiedManifestCitations } from "../../data/persistence/verifiedManifestBundlePersistence";
import type { TearleadsOptions } from "../../TearleadsOptions";
import type { Identity } from "../identity";
import type { ApiVersion } from "./apiVersion";
import type { Database } from "./database";
import { startAutomaticIdentityProvisioning } from "./deviceKeyHydration";
import type { Network } from "./network";
import type { SyncBillingGate } from "./syncBillingGate";

export interface ApiClientHookTargets {
  readonly apiClient: ApiClient;
  readonly apiVersion: ApiVersion;
  readonly database: Database;
  readonly identity: Identity;
  readonly identityProvisioning: TearleadsOptions["identityProvisioning"];
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly network: Network;
  readonly notifyNetworkFailure: (details: ApiNetworkFailureDetails) => void;
  readonly syncBillingGate: SyncBillingGate;
}

/**
 * Routes the API client's callbacks to the client's runtime state, and starts
 * automatic identity provisioning when the host asked for it.
 */
export function configureApiClientHooks(targets: ApiClientHookTargets): void {
  const { apiClient, database, identity, logError, network } = targets;
  // Projection reads cite bundles this identity's database already
  // verified, and the organization directories its policy bundles hold.
  apiClient.setVerifiedManifestCitations(
    createVerifiedManifestCitations(
      () => database.execSql,
      heldDirectoryCitations,
    ),
  );
  apiClient.setOnError((message) => logError(message));
  // Authoritative host sources own connectivity; callbacks stay reachability hints.
  apiClient.setOnNetworkError(() => network.reportReachability(false));
  apiClient.setOnNetworkSuccess(() => network.reportReachability(true));
  apiClient.setOnApiVersion((version) => targets.apiVersion.observe(version));
  apiClient.setOnNetworkFailure((error) =>
    targets.notifyNetworkFailure(error.details),
  );
  apiClient.setOnPaymentRequired((organizationId) =>
    targets.syncBillingGate.notifyPaymentRequired(organizationId),
  );
  if (targets.identityProvisioning === "auto") {
    startAutomaticIdentityProvisioning({
      database,
      generateIdentity: () => identity.generate(),
      hasSigningKeyPair: () =>
        Boolean(identity.signingKeyPair || identity.rootIdentity),
      logError,
    });
  }
}
