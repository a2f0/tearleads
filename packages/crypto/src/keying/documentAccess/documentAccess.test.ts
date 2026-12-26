import { expect, test } from "bun:test";
import { createSingleUserContainerFixture } from "../containerAccess/containerAccessScenario.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  AttachmentBindAccessEventBody,
  AttachmentDetachAccessEventBody,
  KeyingCanonicalJson,
} from "../index";
import {
  verifyAttachmentBindingEvent,
  verifyAttachmentDetachEvent,
  verifyDocumentLinkSetManifest,
} from "../index";
import { createSignedAttachmentEvent } from "./attachmentAccessEvent.testFixtures";
import {
  buildDocumentLinkTransition,
  verifyDocumentLinkTransition,
} from "./documentAccessScenario.testFixtures";

async function createWriterContainerPair() {
  const writerUserId = "writer-user";
  const { container: firstContainer, signer: writerSigning } =
    await createSingleUserContainerFixture({
      containerId: "container-a",
      containerKeyEpochId: "container-a-key-epoch-1",
      userId: writerUserId,
      accessLevel: "write",
    });
  const { container: secondContainer } = await createSingleUserContainerFixture(
    {
      containerId: "container-b",
      containerKeyEpochId: "container-b-key-epoch-1",
      userId: writerUserId,
      accessLevel: "write",
      signer: writerSigning,
    },
  );
  return { firstContainer, secondContainer, writerSigning, writerUserId };
}

test("verifyDocumentLinkSetManifest advances signed link and unlink heads", async () => {
  const { firstContainer, secondContainer, writerSigning, writerUserId } =
    await createWriterContainerPair();
  const documentId = "document-1";
  const { result: initialResult } = await verifyDocumentLinkTransition({
    documentId,
    targetContainer: firstContainer,
    linkedContainerIds: [firstContainer.state.containerId],
    signer: writerSigning,
    signerUserId: writerUserId,
  });

  expect(initialResult.ok).toBe(true);
  if (!initialResult.ok) {
    throw initialResult.error;
  }

  const {
    event: linkEvent,
    manifest: linkedManifest,
    result: linkResult,
  } = await verifyDocumentLinkTransition({
    documentId,
    targetContainer: secondContainer,
    linkedContainerIds: [
      firstContainer.state.containerId,
      secondContainer.state.containerId,
    ],
    dependencyContainers: [firstContainer, secondContainer],
    previousManifest: initialResult.value,
    epoch: 2,
    signer: writerSigning,
    signerUserId: writerUserId,
    authorizingContainerPaths: [[firstContainer]],
  });
  // A link request carries only the hash: the derived manifest verifies the
  // same way.
  expect(
    await verifyDocumentLinkSetManifest({
      expectedManifestHash: linkedManifest.manifestHash,
      event: linkEvent,
      previousManifest: initialResult.value,
      authorizingContainerPaths: [[firstContainer]],
      targetContainerPath: [secondContainer],
    }),
  ).toEqual(linkResult);

  expect(linkResult.ok).toBe(true);
  if (!linkResult.ok) {
    throw linkResult.error;
  }
  expect(linkResult.value.state.linkedContainerIds).toEqual([
    firstContainer.state.containerId,
    secondContainer.state.containerId,
  ]);

  const { result: unlinkResult } = await verifyDocumentLinkTransition({
    documentId,
    eventType: "document.unlink",
    targetContainer: secondContainer,
    linkedContainerIds: [firstContainer.state.containerId],
    dependencyContainers: [firstContainer, secondContainer],
    previousManifest: linkResult.value,
    epoch: 3,
    signer: writerSigning,
    signerUserId: writerUserId,
    authorizingContainerPaths: [[firstContainer]],
  });

  expect(unlinkResult.ok).toBe(true);
  if (!unlinkResult.ok) {
    throw unlinkResult.error;
  }
  expect(unlinkResult.value.state.linkedContainerIds).toEqual([
    firstContainer.state.containerId,
  ]);
});

test("verifyDocumentLinkSetManifest rejects forged linked containers", async () => {
  const { firstContainer, secondContainer, writerSigning, writerUserId } =
    await createWriterContainerPair();
  const { result } = await verifyDocumentLinkTransition({
    documentId: "document-1",
    targetContainer: firstContainer,
    linkedContainerIds: [
      firstContainer.state.containerId,
      secondContainer.state.containerId,
    ],
    signer: writerSigning,
    signerUserId: writerUserId,
  });

  expectVerificationError(result, "hash_mismatch");
});

test("attachment binding events prove signed document write authority", async () => {
  const writerUserId = "writer-user";
  const { container, signer: writerSigning } =
    await createSingleUserContainerFixture({
      containerId: "attachment-container",
      containerKeyEpochId: "attachment-container-key-epoch-1",
      userId: writerUserId,
      accessLevel: "write",
    });
  const { manifest: documentManifest } = await buildDocumentLinkTransition({
    documentId: "attachment-document",
    targetContainer: container,
    linkedContainerIds: [container.state.containerId],
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const signAttachment = (
    body: AttachmentBindAccessEventBody | AttachmentDetachAccessEventBody,
  ) =>
    createSignedAttachmentEvent({
      body,
      dependencyManifestHashes: [
        documentManifest.manifestHash,
        container.manifestHash,
      ],
      objectId: body.blobId,
      organizationId: documentManifest.state.organizationId,
      signer: writerSigning,
      signerUserId: writerUserId,
    });
  const bindBody: AttachmentBindAccessEventBody = {
    eventType: "attachment.bind",
    bindingId: "binding-1",
    blobId: "blob-1",
    documentId: documentManifest.state.documentId,
    slotId: "slot-1",
    expectedBindingId: null,
    documentManifestHash: documentManifest.manifestHash,
  };
  const bindEvent = await signAttachment(bindBody);

  const bindResult = await verifyAttachmentBindingEvent({
    body: bindBody as unknown as KeyingCanonicalJson,
    event: bindEvent,
    signerPublicKey: writerSigning.signingPublicKey,
    documentManifest,
    authorizingContainerPaths: [[container]],
  });
  expect(bindResult.ok).toBe(true);
  if (!bindResult.ok) {
    throw bindResult.error;
  }
  expect(bindResult.value).toMatchObject({
    bindingId: "binding-1",
    blobId: "blob-1",
    documentId: "attachment-document",
    documentManifestHash: documentManifest.manifestHash,
  });

  const missingAuthorityResult = await verifyAttachmentBindingEvent({
    body: bindBody as unknown as KeyingCanonicalJson,
    event: bindEvent,
    signerPublicKey: writerSigning.signingPublicKey,
    documentManifest,
    authorizingContainerPaths: [],
  });
  expectVerificationError(missingAuthorityResult, "missing_dependency");

  const detachBody: AttachmentDetachAccessEventBody = {
    eventType: "attachment.detach",
    bindingId: bindBody.bindingId,
    blobId: bindBody.blobId,
    documentId: bindBody.documentId,
    slotId: bindBody.slotId,
    documentManifestHash: documentManifest.manifestHash,
  };
  const detachEvent = await signAttachment(detachBody);
  const detachResult = await verifyAttachmentDetachEvent({
    body: detachBody as unknown as KeyingCanonicalJson,
    event: detachEvent,
    signerPublicKey: writerSigning.signingPublicKey,
    documentManifest,
    authorizingContainerPaths: [[container]],
  });

  expect(detachResult.ok).toBe(true);
});
