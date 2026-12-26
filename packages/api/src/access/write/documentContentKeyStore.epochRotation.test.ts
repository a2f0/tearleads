import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import {
  storeDocumentBundleAttempt,
  storeInitialDocumentBundleForSetup,
} from "../../../test/helpers/accessWrite/contentKeyFixtures";
import {
  createVerifiedContainerManifest,
  createVerifiedDocumentLinkSetManifest,
  insertContainerKeyEpoch,
  setupDocumentTargets,
  signedDocumentContentKeyBundleInput,
  targetEnvelopes,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { getLatestCurrentDocumentContentKeyBundle } from "../read/documentContentKeyStore";
import { resolveCurrentDocumentKekTargets } from "../read/documentKekTargets";
import { storeVerifiedAccessManifest } from "./accessManifestStore";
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

async function expectSameEpochRejectedAfterTargetChange(input: {
  readonly documentId: string;
  readonly targets: Awaited<
    ReturnType<typeof resolveCurrentDocumentKekTargets>
  >;
  readonly envelopes: ReturnType<typeof targetEnvelopes>;
  readonly checkStaleLatest: boolean;
}) {
  if (input.checkStaleLatest) {
    await expect(
      getLatestCurrentDocumentContentKeyBundle(
        { currentTargets: input.targets, documentId: input.documentId },
        db,
      ),
    ).rejects.toMatchObject(STALE_BUNDLE_ERROR);
  }
  await expect(
    storeDocumentBundleAttempt({
      contentKeyEpoch: 1,
      documentId: input.documentId,
      includeSignedBundle: false,
      resolvedTargets: input.targets,
      targets: input.envelopes,
    }),
  ).rejects.toMatchObject(ROTATE_EPOCH_ERROR);
}

test("storeDocumentContentKeyBundle requires a new content key epoch after container move", async () => {
  const setup = await setupDocumentTargets(1);
  await storeInitialDocumentBundleForSetup(setup.documentId);

  const movedKeyEpochId = `${setup.firstContainerId}:key-epoch-2`;
  const movedContainer = await createVerifiedContainerManifest({
    containerId: setup.firstContainerId,
    containerKeyEpochId: movedKeyEpochId,
    eventType: "container.move",
    epoch: 2,
    organizationId: setup.organizationId,
    parentContainerId: setup.secondContainerId,
    parentManifestHash: setup.secondContainer.manifestHash,
    previousManifestHash: setup.firstContainer.manifestHash,
    salt: "first-move",
  });
  await storeVerifiedAccessManifest({ verifiedManifest: movedContainer }, db);
  await insertContainerKeyEpoch({
    containerId: setup.firstContainerId,
    keyEpoch: 2,
    keyEpochId: movedKeyEpochId,
    manifestHash: movedContainer.manifestHash,
    parentContainerKeyEpochId: `${setup.secondContainerId}:key-epoch-1`,
  });

  const movedTargets = await resolveCurrentDocumentKekTargets(
    setup.documentId,
    db,
  );
  await expectSameEpochRejectedAfterTargetChange({
    documentId: setup.documentId,
    targets: movedTargets,
    envelopes: targetEnvelopes(movedTargets, "moved"),
    checkStaleLatest: true,
  });

  const rotatedEnvelopes = targetEnvelopes(movedTargets, "rotated");
  await expect(
    storeDocumentBundleAttempt({
      contentKeyEpoch: 2,
      documentId: setup.documentId,
      resolvedTargets: movedTargets,
      targets: rotatedEnvelopes,
    }),
  ).resolves.toMatchObject({
    contentKeyEpoch: 2,
    targets: rotatedEnvelopes,
  });
});

test("storeDocumentContentKeyBundle requires a new content key epoch after container rekey", async () => {
  const setup = await setupDocumentTargets(1);
  const { createdBundle } = await storeInitialDocumentBundleForSetup(
    setup.documentId,
  );

  const rekeyedKeyEpochId = `${setup.firstContainerId}:key-epoch-2`;
  const rekeyedContainer = await createVerifiedContainerManifest({
    containerId: setup.firstContainerId,
    containerKeyEpochId: rekeyedKeyEpochId,
    eventType: "container.rekey",
    epoch: 2,
    organizationId: setup.organizationId,
    previousManifestHash: setup.firstContainer.manifestHash,
    salt: "first-rekey",
  });
  await storeVerifiedAccessManifest({ verifiedManifest: rekeyedContainer }, db);
  await insertContainerKeyEpoch({
    containerId: setup.firstContainerId,
    keyEpoch: 2,
    keyEpochId: rekeyedKeyEpochId,
    manifestHash: rekeyedContainer.manifestHash,
  });
  const rekeyedTargets = await resolveCurrentDocumentKekTargets(
    setup.documentId,
    db,
  );
  await expectSameEpochRejectedAfterTargetChange({
    documentId: setup.documentId,
    targets: rekeyedTargets,
    envelopes: targetEnvelopes(rekeyedTargets, "rekeyed"),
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
  const shrunkManifest = await createVerifiedDocumentLinkSetManifest({
    containerManifestHashes: [setup.firstContainer.manifestHash],
    documentId: setup.documentId,
    epoch: 2,
    linkedContainerIds: [setup.firstContainerId],
    organizationId: setup.organizationId,
    previousManifestHash: setup.documentManifest.manifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: shrunkManifest }, db);
  const shrunkTargets = await resolveCurrentDocumentKekTargets(
    setup.documentId,
    db,
  );
  const shrunkEnvelopes = targetEnvelopes(shrunkTargets, "rotated");
  await expectSameEpochRejectedAfterTargetChange({
    documentId: setup.documentId,
    targets: shrunkTargets,
    envelopes: shrunkEnvelopes,
    checkStaleLatest: false,
  });

  await expect(
    storeDocumentBundleAttempt({
      contentKeyEpoch: 2,
      documentId: setup.documentId,
      resolvedTargets: shrunkTargets,
      targets: shrunkEnvelopes,
    }),
  ).resolves.toMatchObject({
    contentKeyEpoch: 2,
    targets: shrunkEnvelopes,
  });
});
