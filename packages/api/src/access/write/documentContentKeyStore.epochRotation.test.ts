import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import {
  storeDocumentBundleAttempt,
  storeInitialDocumentBundleForSetup,
} from "../../../test/helpers/accessWrite/contentKeyFixtures";
import {
  setupDocumentTargets,
  signedDocumentContentKeyBundleInput,
  storeContainerHead,
  storeDocumentLinkSet,
  targetEnvelopes,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { getLatestCurrentDocumentContentKeyBundle } from "../read/documentContentKeyStore";
import { resolveCurrentDocumentKekTargets } from "../read/documentKekTargets";
import {
  DocumentContentKeyBundleError,
  storeDocumentContentKeyBundleInTransaction,
} from "./documentContentKeyStore";

const STALE_BUNDLE_ERROR = new DocumentContentKeyBundleError(
  "Document content-key bundle is stale",
  409,
  DOCUMENT_SYNC_ERROR_CODES.stateStale,
);
const ROTATE_EPOCH_ERROR = new DocumentContentKeyBundleError(
  "Document content key epoch must rotate after target key material changes",
  409,
);

/** Resolves the changed targets, which the first epoch must refuse. */
async function expectSameEpochRejectedAfterTargetChange(input: {
  readonly documentId: string;
  readonly envelopeSuffix: string;
  readonly checkStaleLatest: boolean;
}) {
  const targets = await resolveCurrentDocumentKekTargets(input.documentId, db);
  if (input.checkStaleLatest) {
    await expect(
      getLatestCurrentDocumentContentKeyBundle(
        { currentTargets: targets, documentId: input.documentId },
        db,
      ),
    ).rejects.toMatchObject(STALE_BUNDLE_ERROR);
  }
  await expect(
    storeDocumentBundleAttempt({
      contentKeyEpoch: 1,
      documentId: input.documentId,
      includeSignedBundle: false,
      resolvedTargets: targets,
      targets: targetEnvelopes(targets, input.envelopeSuffix),
    }),
  ).rejects.toMatchObject(ROTATE_EPOCH_ERROR);
  return targets;
}

async function expectStoredAtSecondEpoch(
  documentId: string,
  resolvedTargets: Awaited<ReturnType<typeof resolveCurrentDocumentKekTargets>>,
) {
  const targets = targetEnvelopes(resolvedTargets, "rotated");
  await expect(
    storeDocumentBundleAttempt({
      contentKeyEpoch: 2,
      documentId,
      resolvedTargets,
      targets,
    }),
  ).resolves.toMatchObject({ contentKeyEpoch: 2, targets });
}

test("storeDocumentContentKeyBundle requires a new content key epoch after container move", async () => {
  const setup = await setupDocumentTargets(1);
  await storeInitialDocumentBundleForSetup(setup.documentId);

  await storeContainerHead({
    containerId: setup.firstContainerId,
    containerKeyEpochId: `${setup.firstContainerId}:key-epoch-2`,
    eventType: "container.move",
    epoch: 2,
    organizationId: setup.organizationId,
    parentContainerId: setup.secondContainerId,
    parentContainerKeyEpochId: `${setup.secondContainerId}:key-epoch-1`,
    parentManifestHash: setup.secondContainer.manifestHash,
    previousManifestHash: setup.firstContainer.manifestHash,
    salt: "first-move",
  });
  const movedTargets = await expectSameEpochRejectedAfterTargetChange({
    documentId: setup.documentId,
    envelopeSuffix: "moved",
    checkStaleLatest: true,
  });

  await expectStoredAtSecondEpoch(setup.documentId, movedTargets);
});

test("storeDocumentContentKeyBundle requires a new content key epoch after container rekey", async () => {
  const setup = await setupDocumentTargets(1);
  const { createdBundle } = await storeInitialDocumentBundleForSetup(
    setup.documentId,
  );

  await storeContainerHead({
    containerId: setup.firstContainerId,
    containerKeyEpochId: `${setup.firstContainerId}:key-epoch-2`,
    eventType: "container.rekey",
    epoch: 2,
    organizationId: setup.organizationId,
    previousManifestHash: setup.firstContainer.manifestHash,
    salt: "first-rekey",
  });
  const rekeyedTargets = await expectSameEpochRejectedAfterTargetChange({
    documentId: setup.documentId,
    envelopeSuffix: "rekeyed",
    checkStaleLatest: true,
  });

  const rotatedEnvelopes = targetEnvelopes(rekeyedTargets, "rotated");
  const rotatedInput = await signedDocumentContentKeyBundleInput({
    // A real older bundle is not the requested new epoch: read afresh.
    carried: { bundle: createdBundle, kind: "created" },
    contentKeyEpoch: 2,
    documentId: setup.documentId,
    resolvedTargets: rekeyedTargets,
    targets: rotatedEnvelopes,
  });
  await expect(
    db.transaction((executor) =>
      storeDocumentContentKeyBundleInTransaction(rotatedInput, executor),
    ),
  ).resolves.toMatchObject({
    contentKeyEpoch: 2,
    targets: rotatedEnvelopes,
  });
});

test("storeDocumentContentKeyBundle requires a new content key epoch after target shrink", async () => {
  const setup = await setupDocumentTargets(2);
  await storeInitialDocumentBundleForSetup(setup.documentId);
  await storeDocumentLinkSet({
    containerManifestHashes: [setup.firstContainer.manifestHash],
    documentId: setup.documentId,
    epoch: 2,
    linkedContainerIds: [setup.firstContainerId],
    organizationId: setup.organizationId,
    previousManifestHash: setup.documentManifest.manifestHash,
  });
  const shrunkTargets = await expectSameEpochRejectedAfterTargetChange({
    documentId: setup.documentId,
    envelopeSuffix: "rotated",
    checkStaleLatest: false,
  });

  await expectStoredAtSecondEpoch(setup.documentId, shrunkTargets);
});
