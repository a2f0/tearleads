import {
  computeContainerKekMaterialId,
  deriveContainerKekWrappingPublicKey,
  generateSigningKeyPair,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import {
  createVerifiedContainerKekStateFixture,
  deriveRequiredDocumentKekTargets,
} from "@tearleads/crypto/container-kek-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { patternBytes } from "../suite";

/**
 * One root container whose owner writes and one reader, and one document linked into it:
 * the smallest signed keying graph the document and container verifiers accept.
 * Built from `@tearleads/crypto`'s exported test fixtures, as its own tests are.
 */
export async function createKeyingScenario(label: string) {
  const writerSigning = generateSigningKeyPair(patternBytes(32, 43, 21));
  const writerUserId = `${label}-writer`;
  const readerUserId = `${label}-reader`;
  const organizationId = `${label}-organization`;
  const containerId = `${label}-container`;
  const documentId = `${label}-document`;
  const containerKek = patternBytes(32, 47, 23);

  const container = await createContainerManifestFixture({
    containerId,
    containerKeyEpochId: await computeContainerKekMaterialId({
      containerId,
      keyEpoch: 1,
      keyMaterial: containerKek,
    }),
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId,
      keyMaterial: containerKek,
    }),
    directGrants: [
      // A root container's creator must grant themselves admin access.
      { subjectType: "user", subjectId: writerUserId, accessLevel: "admin" },
      { subjectType: "user", subjectId: readerUserId, accessLevel: "read" },
    ],
    organizationId,
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const documentEvent = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      eventType: "document.link",
      containerId,
      containerManifestHash: container.manifestHash,
    },
    dependencyManifestHashes: [container.manifestHash],
    objectId: documentId,
    organizationId,
    previousManifestHash: null,
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const documentManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    event: documentEvent,
    linkedContainerIds: [containerId],
    organizationId,
  });
  const containerKekState = await createVerifiedContainerKekStateFixture({
    manifest: container,
    recipientUserId: writerUserId,
    recipientUserIds: [writerUserId, readerUserId],
  });
  const documentKekTargets = await deriveRequiredDocumentKekTargets({
    containerKekStates: [containerKekState],
    documentManifest,
    linkedContainerManifests: [container],
  });

  return {
    container,
    containerKekState,
    documentEvent,
    documentId,
    documentKekTargets,
    documentManifest,
    organizationId,
    readerUserId,
    writerSigning,
    writerUserId,
  };
}
