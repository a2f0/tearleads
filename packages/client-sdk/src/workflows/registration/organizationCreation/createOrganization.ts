import {
  deriveUserEncryptionKeyPair,
  deviceSignerName,
  type EncapsulationKeyPair,
  type SigningKeyPair,
  signOrganizationReplacementAuthorization,
  toFingerprint,
} from "@tearleads/crypto";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import type { DocumentProjectorRegistryInput } from "../../../data/documents/documentKinds";
import type {
  ExecSql,
  ExecSqlClientLike,
} from "../../../data/sqlite/sqlSchema";
import { createExecSql } from "../../../data/sqlite/sqlSchema";
import {
  createApiUserDeviceChainSource,
  createUserDeviceChainResolver,
  loadUserDeviceEnrollment,
  type TrustedUserIdentityResolver,
  type UserEncryptionKeyTarget,
} from "../../../data/trustedUserIdentity";
import {
  buildOrganizationProvisioningArtifacts,
  type OrganizationProvisioningArtifacts,
  type OrganizationProvisioningArtifactsInput,
  type ProvisionedSystemContainerSpec,
  persistOrganizationProvisioningState,
} from "../organizationProvisioning";
import type { ProvisionedStatePrimer } from "../provisionedStatePrimer";
import {
  type CreateOrganizationApi,
  organizationCreationCompletion,
  organizationCreationIntent,
  requestOrganizationCreation,
} from "./organizationCreationIntent";
import {
  makeOrganizationProvisioningAttemptDurable,
  removeNativeSubscriptionRestoreProvisioningAttempt,
} from "./organizationProvisioningAttempt";
import { pinOrganizationReplacementResponse } from "./organizationReplacementVerification";

export type { CreateOrganizationApi } from "./organizationCreationIntent";
export { removeNativeSubscriptionRestoreProvisioningAttempt };

export interface CreateOrganizationInput {
  artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  deviceSigner?: TrustedUserIdentityResolver["deviceSigner"] | undefined;
  identityTrustDomain: string;
  apiClient: CreateOrganizationApi;
  dbClient: ExecSqlClientLike;
  execSql?: ExecSql | undefined;
  documentProjectors?: DocumentProjectorRegistryInput | undefined;
  encapsulationKeyPair: Pick<EncapsulationKeyPair, "publicKey"> &
    Partial<Pick<EncapsulationKeyPair, "secretKey">>;
  /**
   * Returns false once the identity that supplied the key pairs is no longer
   * active. Checked before the remote create (so a stale request is never
   * submitted) and again before local persistence: an identity switch closes
   * or renews the captured database client, so persisting would write another
   * identity's bootstrap — or throw — after the org already exists remotely.
   * The caller discards the result.
   */
  isIdentityCurrent?: (() => boolean) | undefined;
  /** @internal Forwarded to the bootstrap persist; test-only seam. */
  onPersistQueued?: (() => void) | undefined;
  log?: ((message: string) => void) | undefined;
  logError?: ((message: string | Error, cause?: unknown) => void) | undefined;
  /** Overrides the seeded organization profile name; see registration. */
  organizationProfileName?: string | undefined;
  /** Seeds what the committed bootstrap already proves. */
  primeProvisionedState?: ProvisionedStatePrimer | undefined;
  /**
   * App-owned system containers to provision atomically with the new
   * organization (e.g. a trash bin). See registration.
   */
  provisionedSystemContainers?:
    | ReadonlyArray<ProvisionedSystemContainerSpec>
    | undefined;
  /** Purged organization whose personal-org generation this replaces. */
  replacesOrganizationId?: string | undefined;
  /** Marks and durably replays a fresh native-subscription restore target. */
  nativeSubscriptionRestore?: boolean | undefined;
  /** Refreshes the creator's own device chain after a 409 stale user key epoch. */
  refreshUserEncryptionKey?: (() => Promise<void>) | undefined;
  /** Overrides the seeded self roster-profile nickname; see registration. */
  rosterProfileNickname?: string | undefined;
  signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
  /**
   * Optional pre-resolved current user-key-epoch encryption key pair & target.
   * When omitted, loaded from this install's enrolled `user_device_enrollments`
   * row in `dbClient`.
   */
  userEncryptionKey?:
    | {
        readonly keyPair: EncapsulationKeyPair;
        readonly target: UserEncryptionKeyTarget;
      }
    | undefined;
  /**
   * The already-registered user creating the organization; they become its
   * founding admin. The server independently requires this to match the
   * authenticated session.
   */
  userId: string;
}

function isAdoptedReplacementResponse(input: {
  creation: CreateOrganizationInput;
  request: CreateOrganizationRequest;
  response: CreateOrganizationResponse;
}): boolean {
  if (
    input.response.organizationId === input.request.organizationId &&
    input.response.rootContainerId === input.request.rootContainerId
  ) {
    return false;
  }
  if (
    !input.creation.replacesOrganizationId ||
    input.response.userId !== input.creation.userId
  ) {
    throw new Error(
      "Organization provisioning returned an unexpected organization",
    );
  }
  input.creation.log?.(
    `Organization replacement adopted (${input.response.organizationId})`,
  );
  return true;
}

async function resolveOrganizationCreatorUserEncryptionKey(
  input: CreateOrganizationInput,
): Promise<{
  readonly artifactSigner: {
    readonly deviceName: string;
    readonly fingerprint: string;
    readonly privateKey: Uint8Array;
  } | null;
  readonly keyPair: EncapsulationKeyPair;
  readonly target: UserEncryptionKeyTarget;
}> {
  if (input.userEncryptionKey) {
    return {
      artifactSigner: input.artifactSigner ?? null,
      ...input.userEncryptionKey,
    };
  }
  const enrollment = await loadUserDeviceEnrollment(
    input.execSql ?? createExecSql(input.dbClient),
    {
      identityTrustDomain: input.identityTrustDomain,
      userId: input.userId,
    },
  );
  if (
    enrollment?.status !== "enrolled" ||
    enrollment.keyEpochSecrets.length === 0
  ) {
    throw new Error(
      "Creating an organization requires an enrolled user device encryption key",
    );
  }
  const latestSecret = enrollment.keyEpochSecrets.at(-1);
  if (!latestSecret) {
    throw new Error(
      "Creating an organization requires an enrolled user device encryption key",
    );
  }
  const keyPair = deriveUserEncryptionKeyPair(latestSecret);
  const keyFingerprint = await toFingerprint(keyPair.publicKey);
  const artifactSigner =
    input.artifactSigner !== undefined
      ? input.artifactSigner
      : {
          deviceName: deviceSignerName({
            deviceId: enrollment.deviceId,
            stateHash: enrollment.checkpoint.stateHash,
          }),
          fingerprint: await toFingerprint(
            enrollment.signingKeyPair.signingPublicKey,
          ),
          privateKey: enrollment.signingKeyPair.signingPrivateKey,
        };
  return {
    artifactSigner,
    keyPair,
    target: {
      userId: input.userId,
      userDeviceStateHash: enrollment.checkpoint.stateHash,
      userKeyEpoch: enrollment.keyEpochSecrets.length,
      keyFingerprint,
      publicKey: keyPair.publicKey,
    },
  };
}

async function buildOrganizationCandidate(
  input: CreateOrganizationInput,
  rootContainerId: string,
): Promise<OrganizationProvisioningArtifacts | null> {
  const userEncryption =
    await resolveOrganizationCreatorUserEncryptionKey(input);
  const artifactsInput: OrganizationProvisioningArtifactsInput = {
    artifactSigner: userEncryption.artifactSigner,
    identityTrustDomain: input.identityTrustDomain,
    encapsulationKeyPair: input.encapsulationKeyPair,
    organizationProfileName: input.organizationProfileName,
    provisionedSystemContainers: input.provisionedSystemContainers,
    rootContainerId,
    rosterProfileNickname: input.rosterProfileNickname,
    signingKeyPair: input.signingKeyPair,
    userEncryptionKey: userEncryption.target,
    userEncryptionKeyPair: userEncryption.keyPair,
    userId: input.userId,
  };
  const artifacts: OrganizationProvisioningArtifacts =
    await buildOrganizationProvisioningArtifacts(artifactsInput);

  if (input.replacesOrganizationId) {
    const replacementSigningPrivateKey =
      userEncryption.artifactSigner?.privateKey ??
      input.signingKeyPair.signingPrivateKey;
    if (!replacementSigningPrivateKey) {
      throw new Error(
        "Organization replacement requires an artifact signer or signing private key",
      );
    }
    artifacts.replacementAuthorization =
      await signOrganizationReplacementAuthorization(
        {
          ...artifacts,
          replacesOrganizationId: input.replacesOrganizationId,
          rootContainerId,
          userId: input.userId,
        },
        {
          signingPrivateKey: replacementSigningPrivateKey,
        },
      );
  }

  if (
    input.replacesOrganizationId &&
    input.isIdentityCurrent &&
    !input.isIdentityCurrent()
  ) {
    input.log?.(
      "Organization creation aborted: identity changed while building artifacts",
    );
    return null;
  }

  return artifacts;
}

/**
 * Provisions an additional organization for an already-registered user, reusing
 * the exact artifact-build and local-persistence path as registration
 * ({@link buildOrganizationProvisioningArtifacts} /
 * {@link persistOrganizationProvisioningState}). Unlike registration it mints a
 * fresh root container id, signs with the caller's existing identity, and needs
 * no auth challenge — the user is already authenticated.
 */
async function submitOrganizationCreationOnce(
  input: CreateOrganizationInput,
): Promise<
  | {
      readonly status: "received";
      readonly artifacts: OrganizationProvisioningArtifacts;
      readonly request: CreateOrganizationRequest;
      readonly response: CreateOrganizationResponse;
      readonly rootContainerId: string;
    }
  | { readonly status: "stale_user_key_epoch" }
  | { readonly status: "aborted" }
> {
  const rootContainerId = crypto.randomUUID();
  const candidateArtifacts = await buildOrganizationCandidate(
    input,
    rootContainerId,
  );
  if (!candidateArtifacts) return { status: "aborted" };

  const durableAttempt = await makeOrganizationProvisioningAttemptDurable({
    artifacts: candidateArtifacts,
    creationIntent: organizationCreationIntent(input),
    canStartDurableMutation: input.isIdentityCurrent,
    dbClient: input.dbClient,
    nativeSubscriptionRestore: input.nativeSubscriptionRestore,
    replacesOrganizationId: input.replacesOrganizationId,
    rootContainerId,
    userId: input.userId,
  });
  if (!durableAttempt) {
    input.log?.(
      "Organization creation aborted: identity changed before saving artifacts",
    );
    return { status: "aborted" };
  }
  const {
    artifacts,
    request,
    rootContainerId: durableRootContainerId,
  } = durableAttempt;

  if (input.isIdentityCurrent && !input.isIdentityCurrent()) {
    input.log?.(
      "Organization creation aborted: identity changed before provisioning",
    );
    return { status: "aborted" };
  }

  const outcome = await requestOrganizationCreation(input, request);
  if (outcome.status === "stale_user_key_epoch") {
    return { status: "stale_user_key_epoch" };
  }
  if (outcome.status !== "received") return { status: "aborted" };
  return {
    artifacts,
    request,
    response: outcome.response,
    rootContainerId: durableRootContainerId,
    status: "received",
  };
}

export async function createOrganization(
  input: CreateOrganizationInput,
): Promise<CreateOrganizationResponse | null> {
  input.log?.("Creating organization...");

  let submitted = await submitOrganizationCreationOnce(input);
  if (
    submitted.status === "stale_user_key_epoch" &&
    input.refreshUserEncryptionKey
  ) {
    await input.refreshUserEncryptionKey();
    if (input.isIdentityCurrent && !input.isIdentityCurrent()) return null;
    submitted = await submitOrganizationCreationOnce({
      ...input,
      userEncryptionKey: undefined,
    });
  }
  if (submitted.status !== "received") return null;
  const {
    artifacts,
    request,
    response,
    rootContainerId: durableRootContainerId,
  } = submitted;

  if (input.isIdentityCurrent && !input.isIdentityCurrent()) {
    input.log?.(
      "Organization creation discarded: identity changed while provisioning",
    );
    return null;
  }

  const getUserDeviceChainResult = input.apiClient.getUserDeviceChainResult;
  const replacementChainResolver = getUserDeviceChainResult
    ? createUserDeviceChainResolver(
        createApiUserDeviceChainSource({
          getUserDeviceChainResult: (userId, afterVersion, options) =>
            getUserDeviceChainResult.call(
              input.apiClient,
              userId,
              afterVersion,
              options,
            ),
        }),
      )
    : null;
  const replacementDeviceSigner =
    input.deviceSigner ?? replacementChainResolver?.resolveDeviceSigner;

  if (
    input.replacesOrganizationId &&
    !(await pinOrganizationReplacementResponse({
      deviceSigner: replacementDeviceSigner,
      encapsulationPublicKey: input.encapsulationKeyPair.publicKey,
      identityTrustDomain: input.identityTrustDomain,
      replacesOrganizationId: input.replacesOrganizationId,
      response,
      signingPublicKey: input.signingKeyPair.signingPublicKey,
      userDeviceChain: replacementChainResolver?.resolveUserDeviceChain,
      userId: input.userId,
      execSql: createExecSql(input.dbClient),
      stillCurrent: input.isIdentityCurrent,
    }))
  )
    return null;

  if (isAdoptedReplacementResponse({ creation: input, request, response })) {
    // Another device authorized this winning genesis with the same identity.
    // Its encrypted bootstrap will hydrate normally; persisting
    // this device's losing candidate would instead create an unrelated local
    // root. The session reset rebinds retained local data to the winning ids.
    return response;
  }

  input.log?.(`Organization created (${response.organizationId})`);
  await persistOrganizationProvisioningState({
    ...artifacts,
    completeProvisioningAttempt: organizationCreationCompletion(
      input,
      artifacts.organizationId,
    ),
    canStartDurableMutation: input.isIdentityCurrent,
    // No position: the seeded documents are read once, as another session of
    // this user may already have edited them.
    commitLsn: null,
    onPersistQueued: input.onPersistQueued,
    containerId: durableRootContainerId,
    dbClient: input.dbClient,
    documentProjectors: input.documentProjectors,
    log: input.log,
    logError: input.logError,
    primeProvisionedState: input.primeProvisionedState,
    response,
  });

  return response;
}
