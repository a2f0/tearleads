import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { deriveOrganizationMetadataContainerSystemSlot } from "../../organization/organizationSystemSlot";
import { MAX_CHECKPOINT_PATH_PART } from "../access/accessManifestCheckpointPath";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import { crossingLength, listArtifactBound } from "../access/accessWire";
import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerAccessManifest } from "./containerAccess";
import {
  containerAccessManifestEvidence,
  containerPathEvidence,
  isReferencedPrincipalMember,
} from "./containerAccessEvidence";
import {
  EVENT_HASH,
  eventOf,
  expecting,
  GROUP,
  GROUP_ROOT,
  key1,
  key2,
  manifestOf,
  onRoot,
  ROOT,
  rootAfter,
  rotation,
  type Scene,
} from "./containerAccessManifestVectorScenes.testFixtures";
import { MAX_CONTAINER_RECITATION_EPOCH } from "./containerAccessReciteBody";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
  policyOf,
  rootState,
  userHead,
  verified,
} from "./containerAccessVectors.testFixtures";

/*
 * How `verifyContainerAccessManifest` crosses into `@tearleads/core`: in one
 * call, with what the vectors cannot hold checked here: the calls it makes,
 * what crosses apart from that call, and what is too long to cross at all.
 */

afterEach(() => {
  mock.restore();
});

const verify = (scene: Scene) =>
  verifyContainerAccessManifest(
    scene as unknown as VerifyContainerAccessManifestInput,
  );

const rootBody = {
  eventType: "container.create",
  parentContainerId: null,
  parentManifestHash: null,
  metadataDocumentId: "document-new",
  systemSlot: null,
  ...key1,
  directGrants: [grant("user", "alice")],
  referencedPrincipalHeads: [],
  referencedUserDeviceHeads: [userHead("alice")],
};

const created = (body: Scene): Scene => ({
  event: eventOf(body, {
    objectId: "container-new",
    previousManifestHash: null,
  }),
});

const stateOf = (body: Scene): Scene => {
  const { eventType: _, ...fields } = body;
  return {
    version: 1,
    containerId: "container-new",
    organizationId: ORGANIZATION,
    epoch: 1,
    previousManifestHash: null,
    eventHash: EVENT_HASH,
    ...fields,
  };
};

const rekey = {
  eventType: "container.rekey",
  parentManifestHash: null,
  ...key2,
  ...rotation,
  referencedPrincipalHeads: [],
  referencedUserDeviceHeads: [userHead("alice")],
};

test("a container access manifest is verified in one call into the core", async () => {
  const scene = await expecting(created(rootBody), stateOf(rootBody));
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  const result = await verify(scene);
  expect(dispatch).toHaveBeenCalledTimes(1);
  if (!result.ok) throw result.error;
  // The verified event is the caller's, and not a copy of it.
  const { event, expectedManifestHash } = scene;
  expect(result.value.event).toBe(event as never);
  expect(result.value.manifestHash).toBe(expectedManifestHash as string);
  expect(result.value.checkpoint).toEqual({
    objectKind: "container",
    objectId: "container-new",
    organizationId: ORGANIZATION,
    epoch: 1,
    manifestHash: result.value.manifestHash,
  });
  // The manifest's heads are its own: changing them leaves the state's.
  expect(result.value.manifest.referencedUserDeviceHeads).toEqual(
    result.value.state.referencedUserDeviceHeads,
  );
  expect(result.value.manifest.referencedUserDeviceHeads).not.toBe(
    result.value.state.referencedUserDeviceHeads,
  );
});

test("a system container's organization slot is the one answer derived apart", async () => {
  const systemSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: ORGANIZATION,
  });
  const body = { ...rootBody, systemSlot };
  const scene = await expecting(created(body), stateOf(body));
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  expect((await verify(scene)).ok).toBe(true);
  // The slot's digest, then the verification.
  expect(dispatch).toHaveBeenCalledTimes(2);
});

test("a checkpoint path too long for the call is checked after it, in parts", async () => {
  const length = MAX_CHECKPOINT_PATH_PART + 3;
  const epoch = 3000;
  const hashAt = (at: number) =>
    at === epoch ? ROOT.manifestHash : at.toString(16).padStart(64, "0");
  const checkpointAt = (at: number) => ({
    objectKind: "container",
    objectId: rootState.containerId,
    organizationId: ORGANIZATION,
    epoch: at,
    manifestHash: hashAt(at),
  });
  const previous = verified({ ...rootState, epoch }, "a1");
  const scene = await expecting(
    {
      ...onRoot(rekey),
      previousManifest: previous,
      previousContainerPath: [previous],
      localCheckpoint: checkpointAt(epoch - length),
      checkpointPredecessors: Array.from({ length }, (_, index) => {
        const at = epoch - length + 1 + index;
        return {
          checkpoint: checkpointAt(at),
          manifest: { previousManifestHash: hashAt(at - 1) },
        };
      }),
    },
    { ...rootAfter(key2), epoch: epoch + 1 },
  );
  const parts = spyOn(
    containerKeyingClient,
    "checkAccessManifestLocalCheckpoint",
  );
  expect((await verify(scene)).ok).toBe(true);
  expect(parts).toHaveBeenCalledTimes(2);

  const { checkpointPredecessors } = scene;
  const predecessors = checkpointPredecessors as unknown[];
  expectVerificationError(
    await verify({ ...scene, checkpointPredecessors: predecessors.slice(1) }),
    "stale_predecessor",
  );
  expectVerificationError(
    await verify({ ...scene, checkpointPredecessors: [] }),
    "stale_predecessor",
  );
});

test("a manifest as received that is too long to cross is read in parts and held to the same hash", async () => {
  const scene = await expecting(onRoot(rekey), rootAfter(key2));
  const derived = await manifestOf(rootAfter(key2));
  const long = {
    ...derived,
    referencedPrincipalHeads: Array.from({ length: 3000 }, (_, index) =>
      groupHead(`group-${String(index).padStart(5, "0")}`),
    ),
  };
  const inParts = spyOn(containerKeyingClient, "verifyAccessManifest");
  const result = await verify({ ...scene, manifest: long });
  expectVerificationError(result, "hash_mismatch");
  expect(result.ok ? "" : result.error.message).toBe(
    "access manifest hash does not match expected hash",
  );
  expect(inParts).toHaveBeenCalled();
  // The derived manifest still decides first.
  const unexpected = await verify({
    ...scene,
    manifest: long,
    expectedManifestHash: hash("00"),
  });
  expect(unexpected.ok ? "" : unexpected.error.message).toBe(
    "container access manifest hash does not match derived state",
  );
});

test("a verification longer than a request carries is refused before it crosses", async () => {
  const users = (count: number) =>
    Array.from(
      { length: count },
      (_, index) => `user-${String(index).padStart(5, "0")}`,
    );
  const stateWith = (count: number) => ({
    ...rootState,
    directGrants: [
      grant("user", "alice"),
      ...users(count).map((id) => grant("user", id, "read")),
    ],
    referencedUserDeviceHeads: [
      userHead("alice"),
      ...users(count).map((id) => userHead(id)),
    ],
  });
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  const refusalOf = async (scene: Scene) => {
    const result = await verify(scene);
    expectVerificationError(result, "invalid_shape");
    return result.ok ? "" : result.error.message;
  };

  // One state past its own bound.
  const huge = verified(stateWith(4000), "a1");
  expect(
    await refusalOf({
      ...onRoot(rekey),
      previousManifest: huge,
      previousContainerPath: [ROOT],
    }),
  ).toBe(
    "container access manifest state is larger than a keying request carries",
  );

  // Artifacts each within their bound and together past the request's.
  const large = verified(stateWith(1400), "a1");
  const crowd = [large, large, large];
  expect(
    await refusalOf({
      ...onRoot(rekey),
      previousManifest: large,
      previousContainerPath: crowd,
      parentContainerPath: crowd,
      destinationParentContainerPath: crowd,
    }),
  ).toBe(
    "container access verification is larger than a keying request carries",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

/**
 * A root's create whose evidence is `short` code units short of what one
 * verification carries: two paths the create does not read fill the rest.
 */
async function sceneNearTheBound(short: number): Promise<Scene> {
  const scene = await expecting(created(rootBody), stateOf(rootBody));
  const filled = (fill: number): Scene => {
    const filler = (length: number) => [
      verified({ ...rootState, containerId: "c".repeat(length) }, "a1"),
    ];
    return {
      ...scene,
      previousContainerPath: filler(Math.floor(fill / 2)),
      destinationParentContainerPath: filler(fill - Math.floor(fill / 2)),
    };
  };
  const lengthOf = async (candidate: Scene) => {
    const evidence = await containerAccessManifestEvidence(
      candidate as unknown as VerifyContainerAccessManifestInput,
    );
    const bound = listArtifactBound("evidence");
    return [
      evidence.body,
      evidence.event,
      evidence.previousManifest,
      evidence.previousContainerPath,
      evidence.destinationParentContainerPath,
    ].reduce<number>(
      (sum, value) => sum + crossingLength(encodeArtifactJson(value, bound)),
      0,
    );
  };
  const room =
    2 * MAX_KEYING_ARTIFACT_JSON_LENGTH - (await lengthOf(filled(0)));
  return filled(room - short);
}

test("a manifest that does not fit beside the rest is read after the call, whatever value it is", async () => {
  const scene = await sceneNearTheBound(0);
  expect((await verify(scene)).ok).toBe(true);
  for (const manifest of [0, "", false, Number.NaN]) {
    const result = await verify({ ...scene, manifest });
    expectVerificationError(result, "invalid_shape");
    expect(result.ok ? "" : result.error.message).toBe(
      "access manifest must be a plain object",
    );
  }
  // One code unit more and nothing crosses.
  const over = await verify(await sceneNearTheBound(-1));
  expect(over.ok ? "" : over.error.message).toBe(
    "container access verification is larger than a keying request carries",
  );
});

test("a checkpoint that does not fit beside the rest is checked after the call", async () => {
  const scene = await sceneNearTheBound(10);
  const { expectedManifestHash } = scene;
  const localCheckpoint = {
    objectKind: "container",
    objectId: "container-new",
    organizationId: ORGANIZATION,
    epoch: 1,
    manifestHash: expectedManifestHash,
  };
  const apart = spyOn(
    containerKeyingClient,
    "checkAccessManifestLocalCheckpoint",
  );
  expect((await verify({ ...scene, localCheckpoint })).ok).toBe(true);
  expect(apart).toHaveBeenCalledTimes(1);
  expectVerificationError(
    await verify({
      ...scene,
      localCheckpoint: { ...localCheckpoint, manifestHash: hash("00") },
    }),
    "equivocation",
  );
});

test("a user is a member of a cited principal by the first policy that holds the cited state", () => {
  const older = groupHead("group-1", { version: 2, stateHash: hash("a0") });
  const policy = policyOf(
    GROUP,
    ["bob"],
    [{ state: older, projection: [{ userId: "alice" }], grants: [] }],
  );
  const ask = (
    membershipAt: "current" | "referenced",
    userId: string,
    reference: unknown,
    policies: readonly unknown[] = [policy],
  ) =>
    isReferencedPrincipalMember(
      { membershipAt, principalPolicies: policies as never, userId },
      reference as never,
    );
  expect(ask("current", "bob", GROUP)).toBe(true);
  expect(ask("current", "alice", GROUP)).toBe(false);
  // A cited older state reads the current members now, and its own then.
  expect(ask("current", "bob", older)).toBe(true);
  expect(ask("referenced", "bob", older)).toBe(false);
  expect(ask("referenced", "alice", older)).toBe(true);
  expect(ask("current", "bob", groupHead("group-2"))).toBe(false);
  expect(ask("current", "bob", { ...GROUP, keyFingerprint: hash("00") })).toBe(
    false,
  );
  // The first policy that holds the state decides, whatever a later one says.
  expect(
    ask("current", "alice", GROUP, [policy, policyOf(GROUP, ["alice"])]),
  ).toBe(false);

  const question = {
    membershipAt: "current",
    principalPolicies: [policy],
    userId: "bob",
  };
  expect(containerPathEvidence(undefined, question as never)).toBeUndefined();
  expect(
    containerPathEvidence([GROUP_ROOT] as never, question as never),
  ).toEqual([
    {
      manifestHash: GROUP_ROOT.manifestHash,
      state: {
        containerId: rootState.containerId,
        organizationId: ORGANIZATION,
        parentContainerId: null,
        parentManifestHash: null,
        systemSlot: null,
        directGrants: GROUP_ROOT.state.directGrants,
      },
      principals: [["group", "group-1", true]],
    },
  ]);
});

test("a create's body names the cited principals its signer is a member of", async () => {
  const body = {
    ...rootBody,
    referencedPrincipalHeads: [
      GROUP,
      groupHead("group-2"),
      null,
      { ...GROUP, version: "3" },
    ],
  };
  const evidence = await containerAccessManifestEvidence({
    ...created(body),
    expectedManifestHash: hash("00"),
    principalPolicies: [
      policyOf(GROUP, ["alice"]),
      policyOf(groupHead("group-2"), ["bob"]),
    ],
  } as unknown as VerifyContainerAccessManifestInput);
  expect(evidence.bodyMembers).toEqual([
    { principalType: "group", principalId: "group-1" },
  ]);
  expect(evidence.organizationMetadataSlot).toBeUndefined();
  expect(evidence.previousManifest).toBeNull();
  expect(evidence.parentContainerPath).toBeUndefined();
});

test("the core holds a re-citation to this package's last epoch", () => {
  const source = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../core/crates/tearleads-core/src/keying/container/grants/change.rs",
    ),
    "utf8",
  );
  const [, epoch] =
    /^pub const MAX_CONTAINER_RECITATION_EPOCH: u32 = ([0-9]+);$/m.exec(
      source,
    ) ?? [];
  expect(Number(epoch)).toBe(MAX_CONTAINER_RECITATION_EPOCH);
});
