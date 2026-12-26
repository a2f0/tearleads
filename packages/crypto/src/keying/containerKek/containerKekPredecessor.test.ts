import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { computeContainerKekMaterialId } from "./containerKekMaterial";
import {
  computeContainerKekPredecessorBridgeHash,
  createContainerKekPredecessorBridge,
  normalizeContainerKekPredecessorBridge,
  unwrapContainerKekPredecessorBridge,
} from "./containerKekPredecessor";
import { createPredecessorBridgePairFixture } from "./containerKekScenario.testFixtures";

test("a successor container KEK unwraps its authenticated predecessor", async () => {
  const { predecessorContainerKey, successorContainerKey, bridge } =
    await createPredecessorBridgePairFixture();

  expect(
    await unwrapContainerKekPredecessorBridge({
      bridge,
      successorContainerKey,
    }),
  ).toEqual(predecessorContainerKey);
  await expect(
    unwrapContainerKekPredecessorBridge({
      bridge,
      successorContainerKey: predecessorContainerKey,
    }),
  ).rejects.toThrow();
});

test("a predecessor bridge rejects key-dependent self-wrapping", async () => {
  const containerId = crypto.randomUUID();
  const containerKey = crypto.getRandomValues(new Uint8Array(32));
  await expect(
    createContainerKekPredecessorBridge({
      containerId,
      predecessorContainerKey: containerKey,
      predecessorContainerKeyEpochId: await computeContainerKekMaterialId({
        containerId,
        keyEpoch: 1,
        keyMaterial: containerKey,
      }),
      successorContainerKey: containerKey,
      successorContainerKeyEpochId: await computeContainerKekMaterialId({
        containerId,
        keyEpoch: 2,
        keyMaterial: containerKey,
      }),
    }),
  ).rejects.toThrow("must use distinct key material");
});

test("predecessor bridge metadata is authenticated", async () => {
  const {
    containerId,
    predecessorContainerKey,
    successorContainerKey,
    bridge,
  } = await createPredecessorBridgePairFixture();

  await expect(
    unwrapContainerKekPredecessorBridge({
      bridge: { ...bridge, containerId: crypto.randomUUID() },
      successorContainerKey,
    }),
  ).rejects.toThrow();
  expect(() =>
    normalizeContainerKekPredecessorBridge({
      ...bridge,
      wrappedKey: "not-base64",
    }),
  ).toThrow();
  expect(() =>
    normalizeContainerKekPredecessorBridge({
      ...bridge,
      wrappedKey: bytesToBase64(new Uint8Array(17)),
    }),
  ).toThrow("ciphertext must be 48 bytes");
  await expect(
    createContainerKekPredecessorBridge({
      containerId,
      predecessorContainerKey,
      predecessorContainerKeyEpochId: bridge.predecessorContainerKeyEpochId,
      successorContainerKey,
      successorContainerKeyEpochId: bridge.predecessorContainerKeyEpochId,
    }),
  ).rejects.toThrow("must connect distinct epochs");
  await expect(
    createContainerKekPredecessorBridge({
      containerId,
      predecessorContainerKey: new Uint8Array(31),
      predecessorContainerKeyEpochId: bridge.predecessorContainerKeyEpochId,
      successorContainerKey,
      successorContainerKeyEpochId: bridge.successorContainerKeyEpochId,
    }),
  ).rejects.toThrow("keys must be 32 bytes");
  expect(await computeContainerKekPredecessorBridgeHash(bridge)).not.toBe(
    await computeContainerKekPredecessorBridgeHash({
      ...bridge,
      iv: bridge.iv.replace(/^./, bridge.iv.startsWith("A") ? "B" : "A"),
    }),
  );
});
