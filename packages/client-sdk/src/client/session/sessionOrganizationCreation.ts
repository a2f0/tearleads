import type { ApiClient } from "@tearleads/api-client";
import type { DocumentProjectorRegistryInput } from "../../data/documents/documentKinds";
import {
  createOrganization as createOrganizationWorkflow,
  type ProvisionedSystemContainerSpec,
} from "../../workflows/registration";
import type { ProvisionedStatePrimer } from "../../workflows/registration/provisionedStatePrimer";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import type {
  CreateOrganizationOptions,
  DeviceEnroller,
  SessionCreateOrganizationResult,
} from "./sessionTypes";

interface SessionOrganizationCreationDependencies {
  readonly identityTrustDomain: string | null;
  readonly api: ApiClient;
  readonly database: Database;
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  readonly enrollDevice?: DeviceEnroller | undefined;
  readonly identity: Identity;
  readonly log: (message: string) => void;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly primeProvisionedState?: ProvisionedStatePrimer | undefined;
  readonly provisionedSystemContainers?:
    | ReadonlyArray<ProvisionedSystemContainerSpec>
    | undefined;
}

export async function createSessionOrganization(
  dependencies: SessionOrganizationCreationDependencies,
  input: {
    readonly isCurrent: () => boolean;
    readonly nativeSubscriptionRestore?: boolean | undefined;
    readonly options?: CreateOrganizationOptions | undefined;
    readonly replacesOrganizationId?: string | undefined;
    readonly userId: string | null;
  },
): Promise<SessionCreateOrganizationResult | null> {
  if (!input.userId) {
    dependencies.log("Create organization skipped: user id is unavailable");
    return null;
  }

  const identitySnapshot = dependencies.identity.snapshot;
  const { encapsulationKeyPair, signingKeyPair } = identitySnapshot;
  if (!signingKeyPair || !encapsulationKeyPair) {
    dependencies.log(
      "Create organization skipped: identity keys are unavailable",
    );
    return null;
  }

  const dbClient = dependencies.database.client;
  if (!dbClient) {
    dependencies.log(
      "Create organization skipped: database client is unavailable",
    );
    return null;
  }

  if (!dependencies.identityTrustDomain)
    throw new Error("Identity trust domain is unavailable");
  const userId = input.userId;
  const isIdentityCurrent = () =>
    input.isCurrent() && dependencies.identity.snapshot === identitySnapshot;
  let response: Awaited<ReturnType<typeof createOrganizationWorkflow>>;
  try {
    response = await createOrganizationWorkflow({
      identityTrustDomain: dependencies.identityTrustDomain,
      apiClient: dependencies.api,
      dbClient,
      execSql: dependencies.database.execSql ?? undefined,
      documentProjectors: dependencies.documentProjectors,
      encapsulationKeyPair,
      isIdentityCurrent,
      log: dependencies.log,
      logError: dependencies.logError,
      nativeSubscriptionRestore: input.nativeSubscriptionRestore,
      organizationProfileName: input.options?.organizationProfileName,
      primeProvisionedState: dependencies.primeProvisionedState,
      provisionedSystemContainers: dependencies.provisionedSystemContainers,
      refreshUserEncryptionKey: dependencies.enrollDevice
        ? async () => {
            await dependencies.enrollDevice?.({
              isCurrent: isIdentityCurrent,
              rootIdentity: {
                rootRecoveryPublicKey: encapsulationKeyPair.publicKey,
                rootSigningPublicKey: signingKeyPair.signingPublicKey,
              },
              rootRecoveryKeyPair: encapsulationKeyPair,
              rootSigningKeyPair: signingKeyPair,
              userId,
            });
          }
        : undefined,
      replacesOrganizationId: input.replacesOrganizationId,
      rosterProfileNickname: input.options?.rosterProfileNickname,
      signingKeyPair,
      userId,
    });
  } catch (error: unknown) {
    dependencies.logError("Organization creation failed", error);
    throw error;
  }

  if (!input.isCurrent() || dependencies.identity.snapshot !== identitySnapshot)
    return null;
  if (!response) {
    dependencies.log("Organization creation failed");
    return null;
  }
  // Creating an organization does not switch the active organization.
  return {
    containerId: response.rootContainerId,
    organizationId: response.organizationId,
  };
}
