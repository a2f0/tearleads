import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerAccessManifest } from "./containerAccess";
import { rekey } from "./containerAccessManifestVectorChangeBodies.testFixtures";
import {
  childState,
  EVENT_HASH,
  eventOf,
  expecting,
  key2,
  type Scene,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  rootState,
  verified,
} from "./containerAccessVectors.testFixtures";

/*
 * Evidence that alone is longer than one call carries: a path with large
 * ancestors. It crosses in parts.
 */

afterEach(() => {
  mock.restore();
});

const verify = (scene: Scene) =>
  verifyContainerAccessManifest(
    scene as unknown as VerifyContainerAccessManifestInput,
  );

test("a path that alone is too long crosses in parts, and its answers still authorize", async () => {
  const many = Array.from({ length: 4500 }, (_, index) =>
    grant("user", `user-${String(index).padStart(5, "0")}`, "read"),
  );
  const bigRoot = verified({ ...rootState, directGrants: many }, "b1");
  const bigMiddle = verified(
    {
      ...rootState,
      containerId: "container-middle",
      parentContainerId: rootState.containerId,
      parentManifestHash: bigRoot.manifestHash,
      directGrants: [grant("user", "bob", "write"), ...many],
    },
    "b2",
  );
  const state = {
    ...childState,
    parentContainerId: "container-middle",
    parentManifestHash: bigMiddle.manifestHash,
  };
  const child = verified(state, "a2");
  const body = {
    ...rekey,
    parentManifestHash: bigMiddle.manifestHash,
    referencedUserDeviceHeads: state.referencedUserDeviceHeads,
  };
  const by = (signerUserId: string) =>
    eventOf(body, {
      objectId: state.containerId,
      previousManifestHash: child.manifestHash,
      dependencyManifestHashes: [bigMiddle.manifestHash],
      signerUserId,
    });
  const scene = await expecting(
    {
      event: by("bob"),
      previousManifest: child,
      previousContainerPath: [bigRoot, bigMiddle, child],
    },
    {
      ...state,
      ...key2,
      epoch: state.epoch + 1,
      previousManifestHash: child.manifestHash,
      eventHash: EVENT_HASH,
    },
  );
  const answers = spyOn(containerKeyingClient, "resolveContainerPathAccess");
  // `bob` writes by the middle container's grant, which crossed in a part.
  expect((await verify(scene)).ok).toBe(true);
  expect(answers).toHaveBeenCalledTimes(3);
  expectVerificationError(
    await verify({ ...scene, event: by("user-00007") }),
    "unauthorized",
  );
  // The shortened path is still held to its shape.
  expectVerificationError(
    await verify({ ...scene, previousContainerPath: [bigMiddle, child] }),
    "missing_dependency",
  );
});
