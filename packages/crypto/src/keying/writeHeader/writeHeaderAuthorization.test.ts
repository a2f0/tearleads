import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { userGrant } from "../containerAccess/containerAccessScenario.testFixtures";
import {
  createVerifiedContainerKekStateFixture,
  deriveRequiredDocumentKekTargets,
} from "../containerKek/containerKek.testFixtures";
import { createKeyedContainerFixture } from "../containerKek/containerKekScenario.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import {
  computeBlobAccessManifestHash,
  computeDocumentContentKeyTargetHash,
} from "../index";
import {
  createBlobWriteScenario,
  createDocumentWriteScenario,
} from "./writeHeaderScenario.testFixtures";

test("write headers prove blob write access through derived attachment targets", async () => {
  const writerSigning = generateSigningSeedAndKeyPair();
  const readerSigning = generateSigningSeedAndKeyPair();
  const writerUserId = "blob-writer-user";
  const readerUserId = "blob-reader-user";
  const organizationId = "blob-write-organization";
  const blobId = "blob-write-proof";
  const scenario = await createBlobWriteScenario({
    organizationId,
    blobId,
    documentId: "blob-write-document",
    binding: { bindingId: "blob-write-binding", slotId: "slot-a" },
    container: {
      containerId: "blob-write-container",
      keyMaterialLabel: "blob-write-container-key-1",
      directGrants: [
        userGrant(writerUserId, "write"),
        userGrant(readerUserId, "read"),
      ],
    },
    recipientUserIds: [writerUserId, readerUserId],
    writerUserId,
    writerSigning,
  });

  expect(scenario.blobKekTargets.blobAccessManifestHash).toBe(
    await computeBlobAccessManifestHash({
      version: 1,
      blobId,
      organizationId,
      activeBindingIds: [scenario.binding.bindingId],
      documentManifestHashes: [scenario.documentManifest.manifestHash],
      linkedContainerManifestHashes: [scenario.container.manifestHash],
      linkedContainerKeyEpochIds: [
        scenario.containerKekState.containerKeyEpochId,
      ],
      blobKeyTargetHash: scenario.blobKekTargets.blobKeyTargetHash,
    }),
  );

  const writerHeader = await scenario.signBlobHeader();
  expect((await scenario.verifyBlobHeader(writerHeader)).ok).toBe(true);

  const readerHeader = await scenario.signBlobHeader({
    contentRecordId: "22222222-2222-4222-8222-222222222222",
    signing: readerSigning,
    writerUserId: readerUserId,
  });
  expectVerificationError(
    await scenario.verifyBlobHeader(
      readerHeader,
      readerSigning.signingPublicKey,
    ),
    "unauthorized",
  );

  const staleHeader = await scenario.signBlobHeader({
    contentRecordId: "33333333-3333-4333-8333-333333333333",
    targetHash: await fixtureHash("blob-stale-target"),
  });
  expectVerificationError(
    await scenario.verifyBlobHeader(staleHeader),
    "hash_mismatch",
  );
});

test("write header authorization covers every linked container target and historical state", async () => {
  const writerSigning = generateSigningSeedAndKeyPair();
  const writerUserId = "writer-multi-link";
  const organizationId = "organization-multi-link";
  const scenario = await createDocumentWriteScenario({
    organizationId,
    documentId: "document-multi-link",
    containers: [
      {
        containerId: "container-multi-write",
        keyMaterialLabel: "container-multi-write-key-1",
        directGrants: [userGrant(writerUserId, "write")],
      },
      {
        containerId: "container-multi-read",
        keyMaterialLabel: "container-multi-read-key-1",
        directGrants: [userGrant(writerUserId, "read")],
      },
    ],
    writerUserId,
    writerSigning,
  });
  const [writeContainer, readContainer] = scenario.containers;
  if (!writeContainer || !readContainer) {
    throw new Error("Expected write and read containers");
  }
  const historicalTargets = scenario.documentKekTargets;
  const header = await scenario.signHeader();

  expect((await scenario.verifyHeader({ header })).ok).toBe(true);

  const firstHistoricalTarget = historicalTargets.targets[0];
  if (!firstHistoricalTarget) {
    throw new Error("Expected at least one historical document target");
  }
  const partialTargetHash = await computeDocumentContentKeyTargetHash([
    firstHistoricalTarget,
  ]);
  const partialHeader = await scenario.signHeader({
    contentRecordId: "33333333-3333-4333-8333-333333333333",
    targetHash: partialTargetHash,
  });
  expectVerificationError(
    await scenario.verifyHeader({ header: partialHeader }),
    "hash_mismatch",
  );

  const duplicateHistoricalTarget = {
    ...firstHistoricalTarget,
    containerKeyEpoch: firstHistoricalTarget.containerKeyEpoch + 1,
    containerKeyEpochId: "container-multi-write-key-duplicate",
  };
  const duplicateContainerTargets = {
    ...historicalTargets,
    documentKeyTargetHash: await computeDocumentContentKeyTargetHash([
      firstHistoricalTarget,
      duplicateHistoricalTarget,
    ]),
    targets: [firstHistoricalTarget, duplicateHistoricalTarget],
  };
  const duplicateContainerHeader = await scenario.signHeader({
    contentRecordId: "44444444-4444-4444-8444-444444444444",
    targetHash: duplicateContainerTargets.documentKeyTargetHash,
  });
  expectVerificationError(
    await scenario.verifyHeader({
      header: duplicateContainerHeader,
      documentKekTargets: duplicateContainerTargets,
    }),
    "hash_mismatch",
  );

  const laterWriteContainer = await createKeyedContainerFixture({
    containerId: writeContainer.state.containerId,
    keyMaterialLabel: "container-multi-write-key-2",
    directGrants: [userGrant(writerUserId, "read")],
    epoch: 2,
    organizationId,
    previousManifestHash: writeContainer.manifestHash,
  });
  const laterTargets = await deriveRequiredDocumentKekTargets({
    containerKekStates: [
      await createVerifiedContainerKekStateFixture({
        manifest: laterWriteContainer,
        recipientUserId: writerUserId,
      }),
      await createVerifiedContainerKekStateFixture({
        manifest: readContainer,
        recipientUserId: writerUserId,
      }),
    ],
    documentManifest: scenario.documentManifest,
    linkedContainerManifests: [laterWriteContainer, readContainer],
  });
  expectVerificationError(
    await scenario.verifyHeader({
      header,
      authorizingContainerPaths: [[laterWriteContainer]],
      documentKekTargets: laterTargets,
    }),
    "hash_mismatch",
  );
});
