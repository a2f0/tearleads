import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { organizationBilling, users } from "@tearleads/api-shared/schema";
import {
  readKeyingCanonicalJson,
  serializeKeyingCanonicalJson,
  verifySignedPrincipalState,
} from "@tearleads/crypto";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import {
  type CreateOrganizationResponse,
  isCreateOrganizationResponse,
} from "@tearleads/validators/response";
import { and, eq, isNull, type SQL } from "drizzle-orm";
import {
  loadCurrentUserDeviceHead,
  lockUserDeviceChainsShared,
} from "../../../access/read/userDeviceHeads";
import { sha256Hex } from "../../../utils/sha256";
import { isOperatorOrganization } from "../../billing/operatorOrganizationBilling";
import {
  assertOrganizationCanSync,
  OrganizationSyncDisabledError,
} from "../../billing/organizationSyncEligibility";
import { lockPrincipalMutationInTransaction } from "../../principals/principalMutationLock";
import { loadArtifactSignerPublicKey } from "../../signerPublicKey";
import {
  appendOrganizationReadModelChangeInTransaction,
  lockOrganizationReadModelHeadForUpdateInTransaction,
} from "../readModel/readModelChanges";
import {
  isStoredResponseTo,
  readOrganizationCreationReplay,
  recordOrganizationCreationReplay,
} from "./organizationCreationReplay";
import { validateOrganizationReplacementAuthorization } from "./organizationReplacementAuthorization";
import {
  type OrganizationProvisioningSigner,
  provisionOrganizationInTransaction,
} from "./provisionOrganization";
import {
  OrganizationProvisioningError,
  toOrganizationProvisioningError,
} from "./provisionOrganizationError";
import { toOrganizationProvisioningResponse } from "./provisionOrganizationResponse";
import {
  validateOrganizationProvisioningStructure,
  validateOrganizationProvisioningUserKeyEpoch,
} from "./provisionOrganizationValidation";

function nativeRestoreRequestSha256(input: CreateOrganizationRequest): string {
  return sha256Hex(
    `tearleads.native-restore-provisioning-request.v1\0${serializeKeyingCanonicalJson(
      readKeyingCanonicalJson(input, "native restore provisioning request"),
    )}`,
  );
}

/**
 * Resolves the founding admin's stored identity and the public key that signed
 * `initialOrganizationPolicy.state` (either the root signing key or an active
 * device signing key). Pre-transaction verification allows stored (possibly
 * removed) devices so lost-response replays still verify; a fresh provisioning
 * re-checks that the device is currently active inside the transaction.
 */
async function readProvisioningUser(
  db: ApiDatabase,
  input: CreateOrganizationRequest,
): Promise<{
  readonly deviceName: string;
  readonly encapsulationFingerprint: string;
  readonly fingerprint: string;
  readonly rootFingerprint: string;
  readonly signingPublicKey: Uint8Array;
}> {
  const [user] = await db
    .select({
      deletedAt: users.deletedAt,
      encapsulationKeyFingerprint: users.encapsulationKeyFingerprint,
      fingerprint: users.fingerprint,
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!user) {
    throw new OrganizationProvisioningError("User not found", 404);
  }
  if (user.deletedAt !== null) {
    throw new OrganizationProvisioningError("Account deleted", 403);
  }
  const { signerDeviceId, signerUserKeyFingerprint } =
    input.initialOrganizationPolicy.state;
  const signingPublicKey = await loadArtifactSignerPublicKey(db, {
    artifact: { deviceName: signerDeviceId, stored: true },
    error: () =>
      new OrganizationProvisioningError("Invalid provisioning signer", 400),
    fingerprint: signerUserKeyFingerprint,
    userId: input.userId,
  });
  return {
    deviceName: signerDeviceId,
    encapsulationFingerprint: user.encapsulationKeyFingerprint,
    fingerprint: signerUserKeyFingerprint,
    rootFingerprint: user.fingerprint,
    signingPublicKey,
  };
}

async function resolveProvisioningSignerInTransaction(
  tx: DatabaseTransaction,
  userId: string,
  user: Awaited<ReturnType<typeof readProvisioningUser>>,
): Promise<
  OrganizationProvisioningSigner & {
    readonly requireExactUserDeviceStateHash: false;
  }
> {
  await lockUserDeviceChainsShared(tx, [userId]);
  const signingPublicKey = await loadArtifactSignerPublicKey(tx, {
    artifact: { deviceName: user.deviceName, stored: false },
    error: () =>
      new OrganizationProvisioningError("Invalid provisioning signer", 403),
    fingerprint: user.fingerprint,
    userId,
  });
  const deviceHead = await loadCurrentUserDeviceHead(tx, userId);
  if (!deviceHead) {
    throw new OrganizationProvisioningError("User device state not found", 409);
  }
  return {
    ...user,
    signingPublicKey,
    requireExactUserDeviceStateHash: false,
    userDeviceStateHash: deviceHead.stateHash,
    userKeyEpoch: deviceHead.keyEpoch,
    userEncryptionKeyFingerprint: deviceHead.userEncryptionKeyFingerprint,
  };
}

async function assertReplacementReady(
  tx: DatabaseTransaction,
  input: CreateOrganizationRequest,
  userDefaultOrganizationId: string,
): Promise<CreateOrganizationResponse | null> {
  const replacedOrganizationId = input.replacesOrganizationId;
  if (!replacedOrganizationId) return null;
  if (replacedOrganizationId === input.organizationId) {
    throw new OrganizationProvisioningError(
      "A replacement organization must use a fresh organization id",
      409,
    );
  }
  const billingQuery = tx
    .select({
      replacementOrganizationId: organizationBilling.replacementOrganizationId,
      replacementProvisioningResponse:
        organizationBilling.replacementProvisioningResponse,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, replacedOrganizationId))
    .limit(1);
  const [billing] = await billingQuery.for("update");
  if (billing?.status !== "purged") {
    throw new OrganizationProvisioningError(
      "The replaced organization's remote data purge is not complete",
      409,
    );
  }
  if (billing.replacementOrganizationId !== null) {
    const response = billing.replacementProvisioningResponse;
    if (
      (userDefaultOrganizationId !== replacedOrganizationId &&
        userDefaultOrganizationId !== billing.replacementOrganizationId) ||
      !isCreateOrganizationResponse(response) ||
      response.organizationId !== billing.replacementOrganizationId ||
      response.userId !== input.userId
    ) {
      throw new Error(
        "Stored personal organization replacement is inconsistent",
      );
    }
    return response;
  }
  if (userDefaultOrganizationId !== replacedOrganizationId) {
    throw new OrganizationProvisioningError(
      "Only a purged personal organization can be replaced",
      409,
    );
  }
  return null;
}

async function readNativeRestoreReplay(
  tx: DatabaseTransaction,
  input: CreateOrganizationRequest,
): Promise<CreateOrganizationResponse | null> {
  if (!input.nativeSubscriptionRestore) return null;
  const [billing] = await tx
    .select({
      requestSha256: organizationBilling.nativeRestoreProvisioningRequestSha256,
      response: organizationBilling.nativeRestoreProvisioningResponse,
      userId: organizationBilling.nativeRestoreUserId,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, input.organizationId))
    .limit(1);
  if (!billing) return null;
  if (
    billing.userId !== input.userId ||
    billing.requestSha256 !== nativeRestoreRequestSha256(input) ||
    !isStoredResponseTo(billing.response, input)
  ) {
    throw new OrganizationProvisioningError(
      "Stored native restore organization is inconsistent",
      409,
    );
  }
  return billing.response;
}

/** Updates one billing row, refusing with `missing` when none matches. */
async function updateBillingRow(
  tx: DatabaseTransaction,
  input: {
    readonly missing: string;
    readonly values: Partial<typeof organizationBilling.$inferInsert>;
    readonly where: SQL | undefined;
  },
): Promise<void> {
  const [updated] = await tx
    .update(organizationBilling)
    .set(input.values)
    .where(input.where)
    .returning({ organizationId: organizationBilling.organizationId });
  if (!updated) throw new OrganizationProvisioningError(input.missing, 409);
}

async function markNativeRestoreDestination(
  tx: DatabaseTransaction,
  input: CreateOrganizationRequest,
  response: CreateOrganizationResponse,
): Promise<void> {
  if (!input.nativeSubscriptionRestore) return;
  await updateBillingRow(tx, {
    missing: "Native restore organization billing was not provisioned",
    values: {
      nativeRestoreProvisioningResponse: response,
      nativeRestoreProvisioningRequestSha256: nativeRestoreRequestSha256(input),
      nativeRestoreUserId: input.userId,
    },
    where: eq(organizationBilling.organizationId, input.organizationId),
  });
}

async function linkReplacementOrganization(
  tx: DatabaseTransaction,
  input: CreateOrganizationRequest,
  response: CreateOrganizationResponse,
): Promise<void> {
  if (!input.replacesOrganizationId) return;
  await updateBillingRow(tx, {
    missing:
      "The personal organization replacement changed during provisioning",
    values: {
      replacementOrganizationId: input.organizationId,
      replacementProvisioningResponse: response,
    },
    where: and(
      eq(organizationBilling.organizationId, input.replacesOrganizationId),
      eq(organizationBilling.status, "purged"),
      isNull(organizationBilling.replacementOrganizationId),
    ),
  });
}

async function finalizeReplacementDefaultOrganization(
  tx: DatabaseTransaction,
  input: CreateOrganizationRequest,
  response: CreateOrganizationResponse,
): Promise<void> {
  if (!input.finalizeReplacement) return;
  const replacedOrganizationId = input.replacesOrganizationId;
  if (!replacedOrganizationId) {
    throw new OrganizationProvisioningError(
      "Replacement finalization requires a replaced organization",
      400,
    );
  }
  // Lock the read-model head before organization_billing to follow the global
  // `users -> organization_read_model_heads -> organization_billing` order
  // (users is already locked FOR NO KEY UPDATE by createOrganizationInTransaction).
  await lockOrganizationReadModelHeadForUpdateInTransaction(
    tx,
    response.organizationId,
  );
  // Designation locks this row too, so the two serialize: the operator
  // organization never becomes a personal one, whose owner cannot be removed
  // from its Admins and so would hold root nobody could revoke.
  await tx
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, response.organizationId))
    .for("update");
  if (await isOperatorOrganization(tx, response.organizationId)) {
    throw new OrganizationProvisioningError(
      "The operator organization cannot become a personal organization",
      409,
    );
  }
  try {
    await assertOrganizationCanSync(tx, response.organizationId, input.userId);
  } catch (error) {
    if (error instanceof OrganizationSyncDisabledError) {
      throw new OrganizationProvisioningError(
        "The replacement organization is not sync eligible",
        409,
      );
    }
    throw error;
  }
  const [updated] = await tx
    .update(users)
    .set({ defaultOrganizationId: response.organizationId })
    .where(
      and(
        eq(users.id, input.userId),
        eq(users.defaultOrganizationId, replacedOrganizationId),
      ),
    )
    .returning({ id: users.id });
  if (updated?.id === input.userId) {
    // Flipping defaultOrganizationId changes isPersonalOrganizationOwner on the
    // founder's directory row; stamp the directory lane so held cursors observe it.
    await appendOrganizationReadModelChangeInTransaction(tx, {
      lanes: ["directory"],
      organizationId: response.organizationId,
    });
    return;
  }
  const [user] = await tx
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (user?.defaultOrganizationId !== response.organizationId) {
    throw new OrganizationProvisioningError(
      "The personal organization changed during replacement",
      409,
    );
  }
}

async function createOrganizationInTransaction(
  tx: DatabaseTransaction,
  input: CreateOrganizationRequest,
  user: Awaited<ReturnType<typeof readProvisioningUser>>,
  identityTrustDomain: string,
): Promise<CreateOrganizationResponse> {
  // Lock the user row first (before any organization_billing lock) to keep a
  // single global lock order with account deletion and block in-flight
  // organization creation once the account is tombstoned. `FOR NO KEY UPDATE`
  // allows concurrent `FOR KEY SHARE` FK checks (e.g. device-chain commits)
  // while still mutually excluding account deletion and suspension.
  const [lockedUser] = await tx
    .select({
      defaultOrganizationId: users.defaultOrganizationId,
      deletedAt: users.deletedAt,
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
    .for("no key update");
  if (!lockedUser) {
    throw new OrganizationProvisioningError("User not found", 404);
  }
  if (lockedUser.deletedAt !== null) {
    throw new OrganizationProvisioningError("Account deleted", 403);
  }
  if (!input.replacesOrganizationId) {
    // Serialize identical create requests before checking the response. A
    // concurrent winner records its replay payload while this request is
    // waiting on the same organization principal lock.
    await lockPrincipalMutationInTransaction(
      tx,
      "organization",
      input.organizationId,
    );
  }
  // Check replays before validating the live user key epoch so a lost-response
  // retry still succeeds even if a device removal rotated epochs.
  const nativeRestoreReplay = await readNativeRestoreReplay(tx, input);
  if (nativeRestoreReplay) return nativeRestoreReplay;
  const creationReplay = await readOrganizationCreationReplay(tx, input);
  if (creationReplay) return creationReplay;
  const existingReplacement = await assertReplacementReady(
    tx,
    input,
    lockedUser.defaultOrganizationId,
  );
  if (existingReplacement) {
    await finalizeReplacementDefaultOrganization(
      tx,
      input,
      existingReplacement,
    );
    return existingReplacement;
  }
  const signer = await resolveProvisioningSignerInTransaction(
    tx,
    input.userId,
    user,
  );
  validateOrganizationProvisioningUserKeyEpoch(input, signer);
  const provisioned = await provisionOrganizationInTransaction(
    tx,
    input,
    signer,
    {
      identityTrustDomain,
      // A replacement org is not yet the user's default org until finalized, so
      // omit readModel rather than returning a pre-finalization snapshot.
      includeReadModel: !input.replacesOrganizationId,
      initialBilling: "local",
    },
  );
  const response: CreateOrganizationResponse = {
    ...toOrganizationProvisioningResponse(input.userId, provisioned),
    replacementAuthorization: input.replacementAuthorization ?? null,
  };
  await markNativeRestoreDestination(tx, input, response);
  await recordOrganizationCreationReplay(tx, input, response);
  await linkReplacementOrganization(tx, input, response);
  await finalizeReplacementDefaultOrganization(tx, input, response);
  return response;
}

/**
 * Provisions an additional organization for an already-registered user. Shares
 * the whole bootstrap sequence with registration via
 * {@link provisionOrganizationInTransaction}; the only difference is that the
 * founding user already exists, so no user row is created and the signer is
 * loaded from storage.
 */
export async function runCreateOrganizationWorkflow(
  db: ApiDatabase,
  input: CreateOrganizationRequest,
  identityTrustDomain: string,
): Promise<CreateOrganizationResponse> {
  if (
    input.nativeSubscriptionRestore &&
    (input.finalizeReplacement || input.replacesOrganizationId)
  ) {
    throw new OrganizationProvisioningError(
      "Native restore cannot replace a personal organization",
      400,
    );
  }
  if (input.finalizeReplacement && !input.replacesOrganizationId) {
    throw new OrganizationProvisioningError(
      "Replacement finalization requires a replaced organization",
      400,
    );
  }
  const user = await readProvisioningUser(db, input);
  // Prove the caller's signature before opening a transaction or reading
  // replay state, so unauthenticated requests cannot probe replays and
  // expensive ML-DSA verification does not hold a DB connection.
  if (
    !(await verifySignedPrincipalState(
      input.initialOrganizationPolicy.state,
      user.signingPublicKey,
    ))
  ) {
    throw new OrganizationProvisioningError("Invalid provisioning signer", 400);
  }
  await validateOrganizationProvisioningStructure(input, user);
  await validateOrganizationReplacementAuthorization(
    input,
    user.signingPublicKey,
  );
  try {
    return await db.transaction((tx) =>
      createOrganizationInTransaction(tx, input, user, identityTrustDomain),
    );
  } catch (error) {
    const provisioningError = toOrganizationProvisioningError(error);
    if (provisioningError) {
      throw provisioningError;
    }
    throw error;
  }
}
