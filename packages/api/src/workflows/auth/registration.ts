import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  userDevices,
  userRootIdentityPops,
  users,
} from "@tearleads/api-shared/schema";
import {
  isKeyingCanonicalJson,
  parseArtifactSigner,
  serializeKeyingCanonicalJson,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import {
  type VerifiedRootIdentityPop,
  verifyRootIdentityPop,
} from "@tearleads/crypto/transparency";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  LEGAL_TERMS_OUTDATED_ERROR_CODE,
  LEGAL_TERMS_VERSION,
} from "@tearleads/validators/legalTerms";
import type { RegistrationRequest } from "@tearleads/validators/request";
import type { RegistrationResponse } from "@tearleads/validators/response";
import { inArray, sql } from "drizzle-orm";
import { insertUserReturningIdentity } from "../../access/write/signerRows";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { readCommitCheckpoint } from "../../documents/commitLsn";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import {
  type OrganizationProvisioningSigner,
  provisionOrganizationInTransaction,
} from "../organizations/provisionOrganization";
import {
  OrganizationProvisioningError,
  toOrganizationProvisioningError,
} from "../organizations/provisionOrganizationError";
import { validateOrganizationProvisioningInput } from "../organizations/provisionOrganizationValidation";
import { enqueueRootIdentityPopTransparencyLeaf } from "../transparency/activeLog";
import { soleDevice } from "./userDevices/commit";
import {
  insertUserDeviceState,
  lockSigningKeyClaims,
} from "./userDevices/store";

export { OrganizationProvisioningError as RegistrationError };

const DUPLICATE_FINGERPRINT_ERROR = "REGISTRATION_DUPLICATE_FINGERPRINT";

export const LEGAL_TERMS_OUTDATED_MESSAGE =
  "The Privacy Policy and Terms of Service have changed. Review and agree to the current revision, then register again.";

/**
 * A registration naming a legal terms revision other than the current one,
 * answered with its own code so a client built with an earlier revision can
 * tell it from a key that is already registered.
 */
export class LegalTermsOutdatedError extends OrganizationProvisioningError {
  override readonly code = LEGAL_TERMS_OUTDATED_ERROR_CODE;

  constructor() {
    super(LEGAL_TERMS_OUTDATED_MESSAGE, 409, LEGAL_TERMS_OUTDATED_ERROR_CODE);
  }
}

/**
 * A registration carries the legal terms revision its user agreed to, and
 * only the current one registers: an identity is never recorded as agreeing
 * to a revision that no longer governs the service.
 */
function requireCurrentLegalTerms(input: RegistrationRequest): void {
  if (input.acceptedLegalTermsVersion !== LEGAL_TERMS_VERSION) {
    throw new LegalTermsOutdatedError();
  }
}

/**
 * Read after the registration committed, as a document create's seed reports
 * its position. The registration stands whatever this read does: a failure is
 * reported and answered with no position, which leaves the client to read its
 * seeded documents once, as without one. Only registration reports a
 * position: a new identity has no other device that could edit its seeded
 * documents before this one subscribes to them.
 */
async function readRegistrationCommitCheckpoint(
  db: ApiDatabase,
): Promise<Pick<RegistrationResponse, "commitLsn" | "commitLsnMode">> {
  try {
    return await readCommitCheckpoint(db);
  } catch (error) {
    reportBackgroundFailure(error);
    return { commitLsn: null, commitLsnMode: "tracked" };
  }
}

async function createRegisteredUser(
  tx: DatabaseTransaction,
  input: {
    encapsulationFingerprint: string;
    encapsulationKeyBytes: Uint8Array;
    fingerprint: string;
    ip: string | null;
    legalTermsVersion: string;
    organizationId: string;
    userId: string;
    signingKeyBytes: Uint8Array;
  },
): Promise<void> {
  // The row the insert returns is the identity the provisioning policy
  // checks read next; the transaction keeps it.
  const user = await insertUserReturningIdentity(tx, {
    id: input.userId,
    fingerprint: input.fingerprint,
    signingPublicKey: bytesToBase64(input.signingKeyBytes),
    encapsulationPublicKey: bytesToBase64(input.encapsulationKeyBytes),
    encapsulationKeyFingerprint: input.encapsulationFingerprint,
    defaultOrganizationId: input.organizationId,
    registrationSourceIpAddress: input.ip,
    legalTermsVersion: input.legalTermsVersion,
    // The database clock, as for `createdAt`: the time the registration
    // carrying the agreement committed, not a client's claim of it.
    legalTermsAcceptedAt: sql`now()`,
  });
  if (!user) {
    throw new Error(DUPLICATE_FINGERPRINT_ERROR);
  }
}

async function claimRegistrationSigningKeys(
  tx: DatabaseTransaction,
  rootFingerprint: string,
  genesisDeviceSigningKeys: readonly string[],
): Promise<void> {
  if (genesisDeviceSigningKeys.includes(rootFingerprint)) {
    throw new OrganizationProvisioningError(
      "A device signing key in initialUserDeviceState is already registered",
      400,
    );
  }
  const allSigningKeys = [rootFingerprint, ...genesisDeviceSigningKeys];
  // A signing key names one root identity or one device, never both.
  // Lock the root key and every genesis device key together in sorted
  // order before reading either table so concurrent registrations and
  // device commits cannot race or deadlock.
  await lockSigningKeyClaims(tx, allSigningKeys);
  // A lost response can leave the browser retrying an already committed
  // registration with the same root ID, and no genesis device signing key
  // may already belong to any root or device. Check both tables in one
  // statement for all signing keys claimed by this registration.
  const claimed = await tx
    .select({ fingerprint: users.fingerprint })
    .from(users)
    .where(inArray(users.fingerprint, allSigningKeys))
    .union(
      tx
        .select({ fingerprint: userDevices.signingKeyFingerprint })
        .from(userDevices)
        .where(inArray(userDevices.signingKeyFingerprint, allSigningKeys)),
    );
  if (claimed.some((row) => row.fingerprint === rootFingerprint)) {
    throw new Error(DUPLICATE_FINGERPRINT_ERROR);
  }
  if (claimed.length > 0) {
    throw new OrganizationProvisioningError(
      "A device signing key in initialUserDeviceState is already registered",
      400,
    );
  }
}

async function verifyOptionalRegistrationRootIdentityPop(
  input: RegistrationRequest,
  keyMaterial: {
    readonly encapsulationKeyBytes: Uint8Array;
    readonly identityTrustDomain: string;
    readonly signingKeyBytes: Uint8Array;
  },
): Promise<VerifiedRootIdentityPop | null> {
  if (input.rootIdentityPop === undefined) {
    return null;
  }
  if (!isCanonicalLowercaseUuid(input.rootIdentityPop.userId)) {
    throw new OrganizationProvisioningError(
      "Invalid rootIdentityPop: userId must be a canonical lowercase UUID",
      400,
    );
  }
  if (!isKeyingCanonicalJson(input.rootIdentityPop)) {
    throw new OrganizationProvisioningError(
      "Invalid rootIdentityPop: must be canonical JSON",
      400,
    );
  }
  const verified = await verifyRootIdentityPop({
    expectedIdentityTrustDomain: keyMaterial.identityTrustDomain,
    expectedUserId: input.userId,
    rootRecoveryPublicKey: keyMaterial.encapsulationKeyBytes,
    rootSigningPublicKey: keyMaterial.signingKeyBytes,
    signedJson: serializeKeyingCanonicalJson(input.rootIdentityPop),
  });
  if (!verified.ok) {
    throw new OrganizationProvisioningError(
      `Invalid rootIdentityPop: ${verified.error.message}`,
      400,
    );
  }
  return verified.value;
}

async function storeRegistrationRootIdentityPop(
  tx: DatabaseTransaction,
  input: RegistrationRequest,
  verifiedPop: VerifiedRootIdentityPop | null,
): Promise<void> {
  if (verifiedPop === null || input.rootIdentityPop === undefined) {
    return;
  }
  await tx.insert(userRootIdentityPops).values({
    identityBundleFingerprint: verifiedPop.identityBundleFingerprint,
    identityTrustDomain: verifiedPop.identityTrustDomain,
    rootRecoveryKeyFingerprint: verifiedPop.rootRecoveryKeyFingerprint,
    rootSigningKeyFingerprint: verifiedPop.rootSigningKeyFingerprint,
    signature: input.rootIdentityPop.signature,
    signedAt: verifiedPop.signedAt,
    statementHash: verifiedPop.statementHash,
    suite: input.rootIdentityPop.suite,
    userId: verifiedPop.userId,
    version: input.rootIdentityPop.version,
  });
  await enqueueRootIdentityPopTransparencyLeaf(tx, verifiedPop);
}

async function verifyRegistrationGenesisDeviceState(
  input: RegistrationRequest,
  keyMaterial: {
    readonly encapsulationKeyBytes: Uint8Array;
    readonly signingKeyBytes: Uint8Array;
  },
) {
  const verifiedGenesis = await verifyUserDeviceStateBundle({
    identity: {
      userId: input.userId,
      rootSigningPublicKey: keyMaterial.signingKeyBytes,
      rootRecoveryPublicKey: keyMaterial.encapsulationKeyBytes,
    },
    progress: null,
    bundle: input.initialUserDeviceState,
  });
  if (!verifiedGenesis.ok) {
    throw new OrganizationProvisioningError(
      `Invalid initialUserDeviceState: ${verifiedGenesis.error.message}`,
      400,
    );
  }
  const genesisStateHash = verifiedGenesis.value.progress.stateHashes[0];
  if (!genesisStateHash) {
    throw new OrganizationProvisioningError(
      "Invalid initialUserDeviceState: missing genesis state hash",
      400,
    );
  }
  return { genesisStateHash, verifiedGenesis: verifiedGenesis.value };
}

export async function runRegistrationWorkflow(
  db: ApiDatabase,
  input: RegistrationRequest,
  keyMaterial: {
    readonly encapsulationFingerprint: string;
    readonly encapsulationKeyBytes: Uint8Array;
    readonly fingerprint: string;
    readonly ip?: string | null;
    readonly signingKeyBytes: Uint8Array;
    readonly identityTrustDomain: string;
  },
) {
  requireCurrentLegalTerms(input);
  const verifiedRootIdentityPop =
    await verifyOptionalRegistrationRootIdentityPop(input, keyMaterial);
  const { genesisStateHash, verifiedGenesis } =
    await verifyRegistrationGenesisDeviceState(input, keyMaterial);
  const genesisDeviceName =
    input.initialOrganizationPolicy.state.signerDeviceId;
  if (parseArtifactSigner(genesisDeviceName).kind === "device") {
    throw new OrganizationProvisioningError(
      "initialOrganizationPolicy root signer cannot claim a device signer name",
      400,
    );
  }
  const signer: OrganizationProvisioningSigner = {
    deviceName: genesisDeviceName,
    encapsulationFingerprint: keyMaterial.encapsulationFingerprint,
    fingerprint: keyMaterial.fingerprint,
    rootFingerprint: keyMaterial.fingerprint,
    signingPublicKey: keyMaterial.signingKeyBytes,
    userDeviceStateHash: genesisStateHash,
    userKeyEpoch: verifiedGenesis.progress.head.keyEpoch,
    userEncryptionKeyFingerprint:
      verifiedGenesis.progress.head.userEncryptionKeyFingerprint,
  };
  await validateOrganizationProvisioningInput(input, signer);
  const genesisDeviceSigningKeys = verifiedGenesis.progress.devices.map(
    (device) => device.signingKeyFingerprint,
  );
  try {
    const provisioned = await db.transaction(async (tx) => {
      await claimRegistrationSigningKeys(
        tx,
        keyMaterial.fingerprint,
        genesisDeviceSigningKeys,
      );
      return provisionOrganizationInTransaction(tx, input, signer, {
        initialBilling: "trial",
        identityTrustDomain: keyMaterial.identityTrustDomain,
        onOrganizationRootCreated: async (organizationId) => {
          await createRegisteredUser(tx, {
            encapsulationFingerprint: keyMaterial.encapsulationFingerprint,
            encapsulationKeyBytes: keyMaterial.encapsulationKeyBytes,
            fingerprint: keyMaterial.fingerprint,
            ip: keyMaterial.ip ?? null,
            legalTermsVersion: input.acceptedLegalTermsVersion,
            organizationId,
            signingKeyBytes: keyMaterial.signingKeyBytes,
            userId: input.userId,
          });
          await storeRegistrationRootIdentityPop(
            tx,
            input,
            verifiedRootIdentityPop,
          );
          await insertUserDeviceState(tx, {
            link: input.initialUserDeviceState.link,
            verified: verifiedGenesis,
          });
        },
      });
    });
    return {
      enrolledDeviceId:
        soleDevice(verifiedGenesis.progress.devices)?.deviceId ?? null,
      userId: input.userId,
      ...provisioned,
      commitCheckpoint: await readRegistrationCommitCheckpoint(db),
    };
  } catch (error) {
    const provisioningError = toOrganizationProvisioningError(error);
    if (provisioningError) {
      throw provisioningError;
    }
    throw error;
  }
}

export function isDuplicateRegistrationFingerprintError(
  error: unknown,
): boolean {
  return (
    error instanceof Error && error.message === DUPLICATE_FINGERPRINT_ERROR
  );
}
