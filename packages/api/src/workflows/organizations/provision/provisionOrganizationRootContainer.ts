import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  type ContainerKeyEpoch,
  type PrincipalPolicyAuthorization,
  readKeyingCanonicalJson,
  sameArtifactSignerDevice,
  type VerifiedAccessEvent,
  type VerifiedContainerAccessManifest,
  verifyContainerAccessManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import type { OrganizationProvisioningRequest } from "@tearleads/validators/request";
import { z } from "zod";
import { servedAccessManifestBundleDigest } from "../../../access/read/accessManifestBundleDigest";
import { storeVerifiedAccessManifestInTransaction } from "../../../access/write/accessManifestStore";
import { storeVerifiedContainerKekStateInTransaction } from "../../../access/write/containerKekStore";
import { readProjectionAccessEvent } from "../../../keyingProjectionRecords";
import {
  parseProjection,
  projectionString,
} from "../../../keyingProjectionSchemas";
import {
  containerKeyEpochSchema,
  containerKeyWrapSchema,
  containerUserRecipientKeySchema,
} from "../../containers/mutations/shared/containerKekRecords";
import { assertPrincipalPoliciesCurrent } from "../../containers/mutations/shared/principalPolicies";
import { enqueueContainerManifestTransparencyLeaf } from "../../transparency/activeLog";
import { OrganizationProvisioningError } from "./provisionOrganizationError";

interface RootContainerSigner {
  readonly deviceName: string;
  readonly fingerprint: string;
  readonly signingPublicKey: Uint8Array;
}

function provisioningShapeError(
  message: string,
): OrganizationProvisioningError {
  return new OrganizationProvisioningError(message, 400);
}

const metadataDocumentIdClaimSchema = z.object({
  metadataDocumentId: projectionString,
});

function readInitialRootContainerMetadataDocumentId(
  input: OrganizationProvisioningRequest,
): string {
  const claim = metadataDocumentIdClaimSchema.safeParse(
    input.initialRootContainer.body,
  );
  return claim.success ? claim.data.metadataDocumentId : "";
}

function requireRootVerification<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: Error },
): T {
  if (result.ok) {
    return result.value;
  }

  throw new OrganizationProvisioningError(result.error.message, 400);
}

function assertInitialRootEventMatchesRegistration(input: {
  deviceName: string;
  event: VerifiedAccessEvent;
  fingerprint: string;
  registration: OrganizationProvisioningRequest;
}): void {
  const { deviceName, event, fingerprint, registration } = input;

  if (
    event.event.eventType !== "container.create" ||
    event.event.objectKind !== "container" ||
    event.event.objectId !== registration.rootContainerId ||
    event.event.organizationId !== registration.organizationId ||
    event.event.signerUserId !== registration.userId ||
    !sameArtifactSignerDevice(event.event.signerDeviceId, deviceName) ||
    event.event.signerKeyFingerprint !== fingerprint
  ) {
    throw new OrganizationProvisioningError(
      "Initial root container event does not match registration",
      400,
    );
  }
}

function assertRootManifestMatchesRegistration(
  manifest: VerifiedContainerAccessManifest,
  input: OrganizationProvisioningRequest,
  metadataDocumentId: string,
): void {
  if (
    manifest.state.containerId !== input.rootContainerId ||
    manifest.state.organizationId !== input.organizationId ||
    manifest.state.parentContainerId !== null ||
    manifest.state.parentManifestHash !== null ||
    manifest.state.metadataDocumentId !== metadataDocumentId
  ) {
    throw new OrganizationProvisioningError(
      "Initial root container manifest does not match registration",
      400,
    );
  }
}

function assertInitialRootKek(
  request: OrganizationProvisioningRequest["initialRootContainer"],
  keyEpoch: ContainerKeyEpoch,
): void {
  if (keyEpoch.keyEpoch !== 1) {
    throw new OrganizationProvisioningError(
      "Initial root container KEK must start at epoch 1",
      400,
    );
  }
  if (request.predecessorBridge !== null) {
    throw new OrganizationProvisioningError(
      "Initial root container KEK cannot have a predecessor bridge",
      400,
    );
  }
  if (request.keyring !== null) {
    throw new OrganizationProvisioningError(
      "Initial root container KEK cannot have a keyring",
      400,
    );
  }
}

/**
 * Verifies the client-signed root container artifacts (access event, manifest,
 * KEK state) against the registration and persists them. Returns the root
 * metadata coordinates the root metadata document must match.
 */
export async function storeInitialRootContainer(
  tx: DatabaseTransaction,
  input: OrganizationProvisioningRequest,
  signer: RootContainerSigner,
  verifiedPrincipalPolicies?: readonly PrincipalPolicyAuthorization[],
): Promise<{
  bundleDigest: string;
  metadataAccessEpoch: number;
  metadataAccessStateHash: string;
  metadataDocumentId: string;
  verifiedManifest: VerifiedContainerAccessManifest;
}> {
  const request = input.initialRootContainer;
  const keyEpoch: ContainerKeyEpoch = parseProjection(
    containerKeyEpochSchema,
    request.keyEpoch,
    "Initial root container key epoch",
    provisioningShapeError,
  );
  assertInitialRootKek(request, keyEpoch);
  const metadataDocumentId = readInitialRootContainerMetadataDocumentId(input);
  const principalPolicies = await assertPrincipalPoliciesCurrent(
    tx,
    request.principalPolicyRefs,
    { evidence: verifiedPrincipalPolicies, requesterUserId: input.userId },
  );

  const event = requireRootVerification(
    await verifySignedAccessEvent({
      body: readKeyingCanonicalJson(
        request.body,
        "Initial root container event body",
      ),
      event: readProjectionAccessEvent(
        request.event,
        "Initial root container event",
        provisioningShapeError,
      ),
      signerPublicKey: signer.signingPublicKey,
    }),
  );

  assertInitialRootEventMatchesRegistration({
    deviceName: signer.deviceName,
    event,
    fingerprint: signer.fingerprint,
    registration: input,
  });

  const manifest = requireRootVerification(
    await verifyContainerAccessManifest({
      event,
      expectedManifestHash: request.expectedManifestHash,
      parentContainerPath: [],
      principalPolicies,
      previousManifest: null,
    }),
  );

  assertRootManifestMatchesRegistration(manifest, input, metadataDocumentId);

  const kekState = requireRootVerification(
    await verifyContainerKekState({
      containerManifest: manifest,
      keyEpoch,
      userRecipientKeys: parseProjection(
        z.array(containerUserRecipientKeySchema),
        request.userRecipientKeys,
        "Initial root container user recipient keys",
        provisioningShapeError,
      ),
      wraps: parseProjection(
        z.array(containerKeyWrapSchema),
        request.wraps,
        "Initial root container wraps",
        provisioningShapeError,
      ),
      principalPolicies,
    }),
  );

  await storeVerifiedAccessManifestInTransaction(
    { verifiedManifest: manifest },
    tx,
  );
  await enqueueContainerManifestTransparencyLeaf(tx, manifest);
  await storeVerifiedContainerKekStateInTransaction(
    { keyring: null, predecessorBridge: null, verifiedState: kekState },
    tx,
  );
  return {
    bundleDigest: await servedAccessManifestBundleDigest(manifest),
    metadataAccessEpoch: manifest.state.epoch,
    metadataAccessStateHash: manifest.manifestHash,
    metadataDocumentId: manifest.state.metadataDocumentId,
    verifiedManifest: manifest,
  };
}
