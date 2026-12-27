import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { userGrant } from "../containerAccess/containerAccessScenario.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { createVerifiedAttachmentBinding } from "../documentAccess/attachmentAccessEvent.testFixtures";
import type { VerifiedContainerKekState } from "../index";
import {
  computeBlobContentKeyTargetHash,
  computeDocumentContentKeyTargetHash,
  deriveBlobKekTargets,
  deriveDocumentKekTargets,
} from "../index";
import { createVerifiedContainerKekStateFixture } from "./containerKek.testFixtures";
import {
  createKeyedContainerFixture,
  createLinkedDocumentFixture,
} from "./containerKekScenario.testFixtures";

async function createWriterContainerWithKek(
  containerId: string,
  writerUserId: string,
  writerSigning: ReturnType<typeof generateSigningSeedAndKeyPair>,
) {
  const manifest = await createKeyedContainerFixture({
    containerId,
    directGrants: [userGrant(writerUserId, "write")],
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const kekState = await createVerifiedContainerKekStateFixture({
    manifest,
    recipientUserId: writerUserId,
  });
  return { manifest, kekState };
}

async function arrangeTwoContainerDocument(input: {
  readonly firstContainerId: string;
  readonly secondContainerId: string;
  readonly documentId: string;
}) {
  const writerUserId = "writer-user";
  const writerSigning = generateSigningSeedAndKeyPair();
  const { manifest: firstContainer, kekState: firstKekState } =
    await createWriterContainerWithKek(
      input.firstContainerId,
      writerUserId,
      writerSigning,
    );
  const { manifest: secondContainer, kekState: secondKekState } =
    await createWriterContainerWithKek(
      input.secondContainerId,
      writerUserId,
      writerSigning,
    );
  const documentManifest = await createLinkedDocumentFixture({
    documentId: input.documentId,
    primaryContainer: firstContainer,
    linkedContainerIds: [
      secondContainer.state.containerId,
      firstContainer.state.containerId,
    ],
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  return {
    writerUserId,
    writerSigning,
    firstContainer,
    secondContainer,
    firstKekState,
    secondKekState,
    documentManifest,
  };
}

test("deriveDocumentKekTargets resolves every linked container KEK target", async () => {
  const {
    firstContainer,
    secondContainer,
    firstKekState,
    secondKekState,
    documentManifest,
  } = await arrangeTwoContainerDocument({
    firstContainerId: "container-a",
    secondContainerId: "container-b",
    documentId: "document-1",
  });

  const result = await deriveDocumentKekTargets({
    documentManifest,
    linkedContainerManifests: [secondContainer, firstContainer],
    containerKekStates: [secondKekState, firstKekState],
  });

  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw result.error;
  }
  expect(result.value.targets).toEqual([
    {
      containerId: firstContainer.state.containerId,
      containerManifestHash: firstContainer.manifestHash,
      containerKeyEpochId: firstKekState.containerKeyEpochId,
      containerKeyEpoch: firstKekState.containerKeyEpoch,
    },
    {
      containerId: secondContainer.state.containerId,
      containerManifestHash: secondContainer.manifestHash,
      containerKeyEpochId: secondKekState.containerKeyEpochId,
      containerKeyEpoch: secondKekState.containerKeyEpoch,
    },
  ]);
  expect(result.value.documentKeyTargetHash).toBe(
    await computeDocumentContentKeyTargetHash(result.value.targets),
  );

  const missingTargetResult = await deriveDocumentKekTargets({
    documentManifest,
    linkedContainerManifests: [firstContainer],
    containerKekStates: [firstKekState],
  });
  expectVerificationError(missingTargetResult, "missing_dependency");

  const staleKekResult = await deriveDocumentKekTargets({
    documentManifest,
    linkedContainerManifests: [firstContainer, secondContainer],
    containerKekStates: [
      firstKekState,
      {
        ...secondKekState,
        accessManifestHash: await fixtureHash("stale-container-manifest"),
      } as VerifiedContainerKekState,
    ],
  });
  expectVerificationError(staleKekResult, "stale_predecessor");
});

// Two containers, a document linked into both and one linked into the
// second, and an active binding of one shared blob from each document.
async function arrangeSharedBlobBindings() {
  const {
    writerUserId,
    writerSigning,
    firstContainer,
    secondContainer,
    firstKekState,
    secondKekState,
    documentManifest: firstDocumentManifest,
  } = await arrangeTwoContainerDocument({
    firstContainerId: "blob-container-a",
    secondContainerId: "blob-container-b",
    documentId: "blob-document-a",
  });
  const secondDocumentManifest = await createLinkedDocumentFixture({
    documentId: "blob-document-b",
    primaryContainer: secondContainer,
    organizationId: firstContainer.state.organizationId,
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const bindBlob = (
    bindingId: string,
    slotId: string,
    documentManifest: typeof firstDocumentManifest,
    container: typeof firstContainer,
  ) =>
    createVerifiedAttachmentBinding({
      bindingId,
      blobId: "blob-shared",
      documentManifest,
      signer: writerSigning,
      signerUserId: writerUserId,
      slotId,
      writePath: [container],
    });
  const firstBinding = await bindBlob(
    "binding-a",
    "slot-a",
    firstDocumentManifest,
    firstContainer,
  );
  const secondBinding = await bindBlob(
    "binding-b",
    "slot-b",
    secondDocumentManifest,
    secondContainer,
  );

  return {
    firstContainer,
    secondContainer,
    firstDocumentManifest,
    secondDocumentManifest,
    firstKekState,
    secondKekState,
    firstBinding,
    secondBinding,
  };
}

test("deriveBlobKekTargets resolves the union of every active attachment binding", async () => {
  const {
    firstContainer,
    secondContainer,
    firstDocumentManifest,
    secondDocumentManifest,
    firstKekState,
    secondKekState,
    firstBinding,
    secondBinding,
  } = await arrangeSharedBlobBindings();

  const result = await deriveBlobKekTargets({
    blobId: "blob-shared",
    activeBindings: [secondBinding, firstBinding],
    documentManifests: [secondDocumentManifest, firstDocumentManifest],
    linkedContainerManifests: [secondContainer, firstContainer],
    containerKekStates: [secondKekState, firstKekState],
  });

  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw result.error;
  }
  expect(result.value.targets).toEqual([
    {
      bindingId: "binding-a",
      documentId: "blob-document-a",
      containerId: firstContainer.state.containerId,
      containerManifestHash: firstContainer.manifestHash,
      containerKeyEpochId: firstKekState.containerKeyEpochId,
      containerKeyEpoch: firstKekState.containerKeyEpoch,
    },
    {
      bindingId: "binding-a",
      documentId: "blob-document-a",
      containerId: secondContainer.state.containerId,
      containerManifestHash: secondContainer.manifestHash,
      containerKeyEpochId: secondKekState.containerKeyEpochId,
      containerKeyEpoch: secondKekState.containerKeyEpoch,
    },
    {
      bindingId: "binding-b",
      documentId: "blob-document-b",
      containerId: secondContainer.state.containerId,
      containerManifestHash: secondContainer.manifestHash,
      containerKeyEpochId: secondKekState.containerKeyEpochId,
      containerKeyEpoch: secondKekState.containerKeyEpoch,
    },
  ]);
  expect(result.value.blobKeyTargetHash).toBe(
    await computeBlobContentKeyTargetHash(result.value.targets),
  );
});

test("deriveBlobKekTargets rejects omitted binding documents and foreign blobs", async () => {
  const {
    firstContainer,
    secondContainer,
    firstDocumentManifest,
    firstKekState,
    secondKekState,
    firstBinding,
    secondBinding,
  } = await arrangeSharedBlobBindings();

  const omittedBindingResult = await deriveBlobKekTargets({
    blobId: "blob-shared",
    activeBindings: [firstBinding, secondBinding],
    documentManifests: [firstDocumentManifest],
    linkedContainerManifests: [firstContainer, secondContainer],
    containerKekStates: [firstKekState, secondKekState],
  });
  expectVerificationError(omittedBindingResult, "missing_dependency");

  const wrongBlobResult = await deriveBlobKekTargets({
    blobId: "other-blob",
    activeBindings: [firstBinding],
    documentManifests: [firstDocumentManifest],
    linkedContainerManifests: [firstContainer, secondContainer],
    containerKekStates: [firstKekState, secondKekState],
  });
  expectVerificationError(wrongBlobResult, "object_mismatch");
});
