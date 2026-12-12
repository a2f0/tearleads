import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createPendingUpdateRecord,
  createSyncResponse,
} from "../../../../test/helpers/data/documentFixtures";
import {
  createEpochThreeHistoryFixture,
  createEpochThreeHistoryPlan,
  expectPoisonIsolation,
  signHistoryUpdate,
  unavailableEpochOneBundle,
  unwrapAllowingUnavailableEpochs,
} from "../../../../test/helpers/workflows/rawHistoryFixtures";
import { targetEnvelopeReference } from "../../../data/documents/shared/readers";
import { DocumentRawHistoryUnavailableError } from "../syncPlan/syncContentKeys";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";

test("decryptable poison outranks an unavailable raw-history sibling", async () => {
  const { close, execSql } = await createTestExecSql(
    "raw-history-unavailable-with-decryptable-poison",
  );
  try {
    const fixture = await createEpochThreeHistoryPlan(execSql);
    const { currentBundle, materializedPlan } = fixture;
    const unavailable = await unavailableEpochOneBundle(
      currentBundle,
      fixture.historicalTarget,
      "550e8400-e29b-41d4-a716-446655440496",
    );
    const unavailableUpdate = {
      ...(await signHistoryUpdate(fixture, {
        contentKeyEpoch: 1,
        id: "550e8400-e29b-41d4-a716-446655440463",
        targetHash: unavailable.bundle.targetHash,
      })),
      authorizationTargets: [targetEnvelopeReference(unavailable.target)],
    };
    const poisonedCurrentUpdate = {
      ...(await signHistoryUpdate(fixture, {
        contentKeyEpoch: 3,
        id: "550e8400-e29b-41d4-a716-446655440464",
        targetHash: currentBundle.targetHash,
      })),
      authorizationTargets: currentBundle.targets.map(targetEnvelopeReference),
    };
    const response = await createSyncResponse(materializedPlan.plan, {
      contentKeyBundles: [unavailable.bundle],
      updates: [unavailableUpdate, poisonedCurrentUpdate],
    });

    const error = expectPoisonIsolation(
      await unwrapAllowingUnavailableEpochs(fixture, response, execSql),
    );
    expect(error.updateId).toBe(poisonedCurrentUpdate.id);
  } finally {
    close();
  }
});

test("an unresolved update does not outrank raw-history availability", async () => {
  const { close, execSql } = await createTestExecSql(
    "raw-history-unavailable-with-unresolved-poison",
  );
  try {
    const fixture = await createEpochThreeHistoryFixture();
    const dependencyAuthor = await createDocument("unresolved-raw-page-author");
    dependencyAuthor.getText("text").update("omitted parent");
    dependencyAuthor.commit();
    const parentVersion = encodeVersionVector(dependencyAuthor);
    dependencyAuthor.getText("text").update("unrelated child");
    dependencyAuthor.commit();
    const childData = exportUpdatesSince(dependencyAuthor, parentVersion);
    dependencyAuthor.free();
    const childVectors = getUpdateVersionVectors(childData);
    const childId = "550e8400-e29b-41d4-a716-446655440465";
    const materializedPlan = await buildMaterializedDocumentSyncPlan({
      author: fixture.author,
      execSql,
      localVersionVector: null,
      pendingUpdates: [
        createPendingUpdateRecord({
          id: childId,
          updateData: bytesToBase64(childData),
          ...childVectors,
        }),
      ],
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      targetSecretKey: fixture.secretKey,
      writerProjection: fixture.currentWriterProjection,
    });
    const currentResponse = await createSyncResponse(materializedPlan.plan);
    const childUpdate = currentResponse.updates[0];
    if (!childUpdate) throw new Error("Expected current update");
    const unavailable = await unavailableEpochOneBundle(
      fixture.currentBundle,
      fixture.historicalTarget,
      "550e8400-e29b-41d4-a716-446655440497",
    );
    const unavailableUpdate = {
      ...(await signHistoryUpdate(
        { ...fixture, materializedPlan },
        {
          contentKeyEpoch: 1,
          id: "550e8400-e29b-41d4-a716-446655440466",
          targetHash: unavailable.bundle.targetHash,
        },
      )),
      authorizationTargets: [targetEnvelopeReference(unavailable.target)],
    };
    const response = {
      ...currentResponse,
      contentKeyBundles: [unavailable.bundle],
      updates: [unavailableUpdate, childUpdate],
    };

    const error = await unwrapAllowingUnavailableEpochs(
      { ...fixture, materializedPlan },
      response,
      execSql,
    );

    // Its missing parent may be the update this reader cannot decrypt, so
    // no dependency verdict is made while any served update is unavailable.
    expect(error).toBeInstanceOf(DocumentRawHistoryUnavailableError);
  } finally {
    close();
  }
});
