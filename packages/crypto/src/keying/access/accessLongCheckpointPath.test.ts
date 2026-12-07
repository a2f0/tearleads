import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { createVerifiedEvent } from "./accessEvent.testFixtures";
import {
  computeAccessManifestHash,
  verifyAccessManifest,
} from "./accessManifest";
import { MAX_CHECKPOINT_PATH_PART } from "./accessManifestCheckpointPath";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
} from "./accessManifestTypes";
import type { AnyVerifiedAccessManifest } from "./accessManifestVerificationTypes";
import {
  verifyAccessManifestLocalCheckpoint,
  verifyIdentityStateCheckpoint,
} from "./checkpoints";

/*
 * The verified manifests between a device's checkpoint and a manifest have
 * no bound: a device may have been away for any number of them. A path
 * longer than one request carries crosses in parts, and `@tearleads/core`
 * resumes each where the last ended.
 */

afterEach(() => {
  mock.restore();
});

const hash = (byte: string) => byte.repeat(32);

describe("a checkpoint path too long to cross whole", () => {
  const LENGTH = 2 * MAX_CHECKPOINT_PATH_PART + 5;
  const checkpointAt = (epoch: number): AccessManifestCheckpoint => ({
    objectKind: "container",
    objectId: "container-1",
    organizationId: "organization-1",
    epoch,
    manifestHash: hash(epoch.toString(16).padStart(2, "0").slice(-2)),
  });
  const evidenceAt = (epoch: number) =>
    ({
      checkpoint: checkpointAt(epoch),
      manifest: { previousManifestHash: checkpointAt(epoch - 1).manifestHash },
    }) as AnyVerifiedAccessManifest;
  const path = Array.from({ length: LENGTH }, (_, index) =>
    evidenceAt(index + 2),
  );
  const current = {
    ...checkpointAt(LENGTH + 2),
    previousManifestHash: checkpointAt(LENGTH + 1).manifestHash,
  };
  const check = (
    checkpointPredecessors: readonly AnyVerifiedAccessManifest[],
    from: AccessManifestCheckpoint & {
      previousManifestHash: string | null;
    } = current,
  ) =>
    verifyAccessManifestLocalCheckpoint({
      current: from,
      localCheckpoint: checkpointAt(1),
      checkpointPredecessors,
    });

  test("holds a manifest it leads to, in parts", () => {
    const calls = spyOn(
      containerKeyingClient,
      "checkAccessManifestLocalCheckpoint",
    );
    expect(() => check(path)).not.toThrow();
    expect(calls).toHaveBeenCalledTimes(3);
  });

  test("is refused wherever it breaks", () => {
    for (const broken of [0, MAX_CHECKPOINT_PATH_PART, LENGTH - 1]) {
      const stale = path.map((evidence, index) =>
        index === broken
          ? ({
              ...evidence,
              manifest: { previousManifestHash: hash("ff") },
            } as AnyVerifiedAccessManifest)
          : evidence,
      );
      expect(() => check(stale)).toThrow(
        "access manifest chain does not extend the local checkpoint",
      );
      const strayed = path.map((evidence, index) =>
        index === broken
          ? ({
              ...evidence,
              checkpoint: { ...evidence.checkpoint, objectId: "container-2" },
            } as AnyVerifiedAccessManifest)
          : evidence,
      );
      expect(() => check(strayed)).toThrow(
        "access manifest checkpoint predecessor object mismatch",
      );
    }
    expect(() => check(path.slice(0, -1))).toThrow(
      "access manifest chain does not extend the local checkpoint",
    );
    expect(() =>
      check(path, { ...current, previousManifestHash: hash("ff") }),
    ).toThrow("access manifest chain does not extend the local checkpoint");
  });

  test("is not read for a manifest at its checkpoint", () => {
    const calls = spyOn(
      containerKeyingClient,
      "checkAccessManifestLocalCheckpoint",
    );
    expect(() =>
      check(path, { ...checkpointAt(1), previousManifestHash: null }),
    ).not.toThrow();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  test("holds a manifest verified against it, after the manifest's own checks", async () => {
    const event = await createVerifiedEvent();
    const manifest: AccessManifest = {
      version: 1,
      objectKind: "container",
      objectId: "container-1",
      organizationId: "organization-1",
      epoch: LENGTH + 2,
      previousManifestHash: event.event.previousManifestHash,
      eventHash: event.eventHash,
      structuralHash: hash("51"),
      grantRoot: hash("61"),
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
      keyTargetHash: hash("71"),
    };
    const expectedManifestHash = await computeAccessManifestHash(manifest);
    const leading = [
      {
        checkpoint: { ...checkpointAt(2), manifestHash: hash("a2") },
        manifest: { previousManifestHash: checkpointAt(1).manifestHash },
      } as AnyVerifiedAccessManifest,
      ...Array.from({ length: LENGTH - 1 }, (_, index) => {
        const epoch = index + 3;
        return {
          checkpoint: {
            ...checkpointAt(epoch),
            manifestHash:
              epoch === LENGTH + 1
                ? (event.event.previousManifestHash ?? "")
                : hash("a2"),
          },
          manifest: { previousManifestHash: hash("a2") },
        } as AnyVerifiedAccessManifest;
      }),
    ];
    const input = {
      manifest,
      expectedManifestHash,
      event,
      localCheckpoint: checkpointAt(1),
    };
    const held = await verifyAccessManifest({
      ...input,
      checkpointPredecessors: leading,
    });
    if (!held.ok) throw held.error;
    expect(held.value.checkpoint.epoch).toBe(LENGTH + 2);

    expectVerificationError(
      await verifyAccessManifest({
        ...input,
        checkpointPredecessors: leading.slice(1),
      }),
      "stale_predecessor",
    );
    // The manifest's own refusal comes before its path's.
    expectVerificationError(
      await verifyAccessManifest({
        ...input,
        expectedManifestHash: hash("00"),
        checkpointPredecessors: leading.slice(1),
      }),
      "hash_mismatch",
    );
  });
});

describe("a checkpoint that is an infinity", () => {
  // Truthy, so it is a checkpoint, and no object, so it is refused: the
  // core cannot tell it from the number that is not one, which is neither.
  const current = {
    objectKind: "container" as const,
    objectId: "container-1",
    organizationId: "organization-1",
    epoch: 2,
    manifestHash: hash("b2"),
    previousManifestHash: hash("b1"),
  };

  test("is refused as a checkpoint that is no object", async () => {
    for (const infinity of [
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const localCheckpoint = infinity as unknown as AccessManifestCheckpoint;
      expect(() =>
        verifyAccessManifestLocalCheckpoint({
          current,
          localCheckpoint,
          checkpointPredecessors: undefined,
        }),
      ).toThrow("access manifest checkpoint must be a plain object");
      const identity = await verifyIdentityStateCheckpoint({
        head: {
          identityId: "identity-1",
          version: 1,
          stateHash: hash("a1"),
          previousStateHash: null,
        },
        localCheckpoint: infinity as unknown as null,
      });
      expectVerificationError(identity, "invalid_shape");
    }
    expect(() =>
      verifyAccessManifestLocalCheckpoint({
        current,
        localCheckpoint: Number.NaN as unknown as null,
        checkpointPredecessors: undefined,
      }),
    ).not.toThrow();
  });
});
