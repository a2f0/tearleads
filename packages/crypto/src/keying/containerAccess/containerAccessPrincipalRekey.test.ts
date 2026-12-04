import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import type { ContainerAccessEventBody } from "../index";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  verifyContainerAccessManifest,
} from "../index";
import { createContainerManifestFixture } from "./containerAccess.testFixtures";
import { normalizeContainerRekeyAccessEventBody } from "./containerAccessRekeyBody";

test("a rekey advances a managed-principal pin without changing grants", async () => {
  const writerUserId = "writer-user";
  const groupId = "group-1";
  const writerSigning = generateSigningSeedAndKeyPair();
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
  const previous = await createContainerManifestFixture({
    containerId: "container-rekey-principal",
    containerKeyEpochId: "container-key-epoch-1",
    directGrants: [
      {
        subjectType: "user",
        subjectId: writerUserId,
        accessLevel: "admin",
      },
      {
        subjectType: "group",
        subjectId: groupId,
        accessLevel: "read",
      },
    ],
    referencedPrincipalHeads: [previousHead],
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      "container-key-epoch-2",
    ),
    eventType: "container.rekey",
    parentManifestHash: null,
    containerKeyEpochId: "container-key-epoch-2",
    keyringHash: "1".repeat(64),
    predecessorBridgeHash: "0".repeat(64),
    referencedPrincipalHeads: [nextHead],
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };
  const event = await createVerifiedContainerAccessEvent({
    body,
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: previous.manifestHash,
    signer: writerSigning,
    signerUserId: writerUserId,
  });
  const manifest = await deriveContainerAccessManifest({
    ...previous.state,
    epoch: previous.state.epoch + 1,
    previousManifestHash: previous.manifestHash,
    eventHash: event.eventHash,
    containerKeyEpochId: body.containerKeyEpochId,
    containerKeyPublicKey: body.containerKeyPublicKey,
    referencedPrincipalHeads: [nextHead],
  });

  const result = await verifyContainerAccessManifest({
    manifest,
    expectedManifestHash: await computeAccessManifestHash(manifest),
    event,
    previousManifest: previous,
    previousContainerPath: [previous],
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
  expect(() => normalizeContainerRekeyAccessEventBody(body)).toThrow();
  expect(() =>
    normalizeContainerRekeyAccessEventBody({
      ...body,
      referencedPrincipalHeads: null,
      referencedUserDeviceHeads: [],
    }),
  ).toThrow("must be an array");
  expect(
    normalizeContainerRekeyAccessEventBody({
      ...body,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    }).referencedPrincipalHeads,
  ).toEqual([]);
});
