import { expect, test } from "bun:test";
import { createSyncResponse } from "../../../../test/helpers/data/documentFixtures";
import {
  createEpochThreeHistoryPlan,
  expectPoisonIsolation,
  signHistoryUpdate,
  unavailableEpochOneBundle,
  unwrapAllowingUnavailableEpochs,
} from "../../../../test/helpers/workflows/rawHistoryFixtures";
import { targetEnvelopeReference } from "../../../data/documents/shared/readers";

test("tampered unavailable targets remain poison instead of availability", async () => {
  const fixture = await createEpochThreeHistoryPlan();
  const { currentBundle, historicalTarget, materializedPlan } = fixture;
  const tamperedTarget = {
    ...historicalTarget,
    containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440498",
  };
  const tamperedBundle = {
    ...currentBundle,
    contentKeyEpoch: 1,
    // Deliberately retain the signed hash while substituting the target list.
    targetHash: currentBundle.targetHash,
    targets: [tamperedTarget],
  };
  const update = {
    ...(await signHistoryUpdate(fixture, {
      contentKeyEpoch: 1,
      id: "550e8400-e29b-41d4-a716-446655440467",
      targetHash: tamperedBundle.targetHash,
    })),
    authorizationTargets: [targetEnvelopeReference(tamperedTarget)],
  };
  const response = await createSyncResponse(materializedPlan.plan, {
    acceptedOutgoingUpdateIds: [],
    contentKeyBundles: [tamperedBundle],
    updates: [update],
  });

  const error = expectPoisonIsolation(
    await unwrapAllowingUnavailableEpochs(fixture, response),
  );
  expect(error.stage).toBe("content_key");
  expect(error.batchUpdateIds).toEqual([update.id]);
});

for (const mismatchedField of ["targetHash", "linkSetManifestHash"] as const) {
  test(`unavailable bundles with mismatched ${mismatchedField} remain integrity failures`, async () => {
    const fixture = await createEpochThreeHistoryPlan();
    const { currentBundle, historicalTarget, materializedPlan } = fixture;
    const substituted = await unavailableEpochOneBundle(
      currentBundle,
      historicalTarget,
      "550e8400-e29b-41d4-a716-446655440497",
    );
    const substitutedBundle = {
      ...substituted.bundle,
      linkSetManifestHash:
        mismatchedField === "linkSetManifestHash"
          ? "substituted-manifest-hash"
          : currentBundle.linkSetManifestHash,
    };
    const update = {
      ...(await signHistoryUpdate(fixture, {
        contentKeyEpoch: 1,
        id: "550e8400-e29b-41d4-a716-446655440468",
        // Keep every other bundle/header field consistent to isolate each check.
        targetHash:
          mismatchedField === "targetHash"
            ? currentBundle.targetHash
            : substitutedBundle.targetHash,
      })),
      authorizationTargets: [
        targetEnvelopeReference(
          mismatchedField === "targetHash"
            ? historicalTarget
            : substituted.target,
        ),
      ],
    };
    const response = await createSyncResponse(materializedPlan.plan, {
      acceptedOutgoingUpdateIds: [],
      contentKeyBundles: [substitutedBundle],
      updates: [update],
    });

    const error = expectPoisonIsolation(
      await unwrapAllowingUnavailableEpochs(fixture, response),
    );
    expect(error.stage).toBe("content_key");
    expect(error.batchUpdateIds).toEqual([update.id]);
  });
}

test("malformed unavailable encrypted records remain poison", async () => {
  const fixture = await createEpochThreeHistoryPlan();
  const unavailable = await unavailableEpochOneBundle(
    fixture.currentBundle,
    fixture.historicalTarget,
    "550e8400-e29b-41d4-a716-446655440495",
  );
  const update = {
    ...(await signHistoryUpdate(fixture, {
      contentKeyEpoch: 1,
      id: "550e8400-e29b-41d4-a716-446655440469",
      targetHash: unavailable.bundle.targetHash,
    })),
    encryptedData: "not-json",
  };
  const response = await createSyncResponse(fixture.materializedPlan.plan, {
    acceptedOutgoingUpdateIds: [],
    contentKeyBundles: [unavailable.bundle],
    updates: [update],
  });

  const error = expectPoisonIsolation(
    await unwrapAllowingUnavailableEpochs(fixture, response),
  );
  expect(error.stage).toBe("encrypted_record");
  expect(error.updateId).toBe(update.id);
});
