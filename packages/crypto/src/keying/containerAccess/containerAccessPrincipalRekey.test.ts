import { expect, test } from "bun:test";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { normalizeContainerAccessEventBody } from "./containerAccessBodies";
import {
  createRekeyBody,
  createSingleUserContainerFixture,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";

test("a rekey advances a managed-principal pin without changing grants", async () => {
  const writerUserId = "writer-user";
  const groupId = "group-1";
  const previousHead = {
    principalType: "group" as const,
    principalId: groupId,
    version: 1,
    keyEpoch: 1,
    stateHash: await fixtureHash("group-state-1"),
    keyFingerprint: await fixtureHash("group-key-1"),
  };
  const nextHead = {
    ...previousHead,
    version: 2,
    keyEpoch: 2,
    stateHash: await fixtureHash("group-state-2"),
    keyFingerprint: await fixtureHash("group-key-2"),
  };
  const { container: previous, signer: writerSigning } =
    await createSingleUserContainerFixture({
      containerId: "container-rekey-principal",
      containerKeyEpochId: "container-key-epoch-1",
      userId: writerUserId,
      accessLevel: "admin",
      extraGrants: [
        { subjectType: "group", subjectId: groupId, accessLevel: "read" },
      ],
      referencedPrincipalHeads: [previousHead],
    });
  const body = createRekeyBody(previous, {
    referencedPrincipalHeads: [nextHead],
  });
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: writerSigning,
    signerUserId: writerUserId,
    stateOverrides: {
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
      referencedPrincipalHeads: [nextHead],
    },
  });

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.state.directGrants).toHaveLength(
      previous.state.directGrants.length,
    );
    expect(result.value.state.directGrants).toEqual(
      expect.arrayContaining(previous.state.directGrants),
    );
    expect(result.value.state.referencedPrincipalHeads).toEqual([nextHead]);
  }
});

test("rekeys require explicit principal heads, including an empty list", () => {
  const body = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest("current-rekey-key"),
    eventType: "container.rekey",
    parentManifestHash: null,
    containerKeyEpochId: "current-rekey-key",
    keyringHash: "1".repeat(64),
    predecessorBridgeHash: "0".repeat(64),
  };
  expect(() => normalizeContainerAccessEventBody(body)).toThrow();
  expect(() =>
    normalizeContainerAccessEventBody({
      ...body,
      referencedPrincipalHeads: null,
      referencedUserDeviceHeads: [],
    }),
  ).toThrow("must be an array");
  expect(
    normalizeContainerAccessEventBody({
      ...body,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    }),
  ).toHaveProperty("referencedPrincipalHeads", []);
});
