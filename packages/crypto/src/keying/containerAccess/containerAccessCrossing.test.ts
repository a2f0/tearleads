import { afterEach, expect, mock, spyOn, test } from "bun:test";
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
import { containerAccessManifestEvidence } from "./containerAccessEvidence";
import {
  EVENT_HASH,
  eventOf,
  expecting,
  key1,
  key2,
  manifestOf,
  onRoot,
  ROOT,
  rootAfter,
  rotation,
  type Scene,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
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

test("a system container's organization slot is derived inside the core", async () => {
  const systemSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: ORGANIZATION,
  });
  const body = { ...rootBody, systemSlot };
  const scene = await expecting(created(body), stateOf(body));
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  expect((await verify(scene)).ok).toBe(true);
  // Organization metadata slot derivation happens in Rust within the single call.
  expect(dispatch).toHaveBeenCalledTimes(1);

  const otherOrgSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: `${ORGANIZATION}-other`,
  });
  const wrongSlotBody = { ...rootBody, systemSlot: otherOrgSlot };
  const wrongSlotScene = await expecting(
    created(wrongSlotBody),
    stateOf(wrongSlotBody),
  );
  dispatch.mockClear();
  const rejected = await verify(wrongSlotScene);
  expect(rejected.ok).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);

  // Parity with TS slot derivation across non-ASCII organization IDs.
  const unicodeOrg = "org-日本語-🔐";
  const unicodeSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: unicodeOrg,
  });
  expect(unicodeSlot).toBe(
    "sys_v1_NyMvLRmflZ5fIgC0ftGalwUrmizMbo5kxEexScrRQQA",
  );
  const unicodeBody = { ...rootBody, systemSlot: unicodeSlot };
  const unicodeScene = await expecting(
    {
      event: eventOf(unicodeBody, {
        objectId: "container-new",
        previousManifestHash: null,
        organizationId: unicodeOrg,
      }),
    },
    { ...stateOf(unicodeBody), organizationId: unicodeOrg },
  );
  dispatch.mockClear();
  expect((await verify(unicodeScene)).ok).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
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

  // A body, a state, and an event each within their bound and together past
  // the request's: nothing of them can cross apart.
  const large = verified(stateWith(1500), "a1");
  const { referencedUserDeviceHeads } = large.state;
  expect(
    await refusalOf({
      ...onRoot(
        { ...rekey, referencedUserDeviceHeads },
        {
          dependencyManifestHashes: Array.from({ length: 6000 }, (_, index) =>
            index.toString(16).padStart(64, "0"),
          ),
        },
      ),
      previousManifest: large,
      previousContainerPath: [ROOT],
    }),
  ).toBe(
    "container access verification is larger than a keying request carries",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

test("paths too long to cross with a verification cross as what each container allows", async () => {
  const users = Array.from(
    { length: 1400 },
    (_, index) => `user-${String(index).padStart(5, "0")}`,
  );
  const state = {
    ...rootState,
    directGrants: [
      grant("user", "alice"),
      ...users.map((id) => grant("user", id, "read")),
    ],
    referencedUserDeviceHeads: [
      userHead("alice"),
      ...users.map((id) => userHead(id)),
    ],
  };
  const large = verified(state, "a1");
  const { referencedUserDeviceHeads } = state;
  // The paths a rekey does not read still cross; three large containers
  // each are more than the request carries beside the state.
  const crowd = [large, large, large];
  const scene = await expecting(
    {
      ...onRoot({ ...rekey, referencedUserDeviceHeads }),
      previousManifest: large,
      previousContainerPath: [large],
      parentContainerPath: crowd,
      destinationParentContainerPath: crowd,
    },
    {
      ...rootAfter(key2),
      directGrants: state.directGrants,
      referencedUserDeviceHeads,
    },
  );
  const answers = spyOn(containerKeyingClient, "resolveContainerPathAccess");
  expect((await verify(scene)).ok).toBe(true);
  expect(answers).toHaveBeenCalled();
  // The answers decide as the grants do: a reader may not rekey.
  const byReader = await verify({
    ...scene,
    event: eventOf(
      { ...rekey, referencedUserDeviceHeads },
      { signerUserId: "user-00007" },
    ),
  });
  expectVerificationError(byReader, "unauthorized");
  // And the path is still held to the manifest it must end at.
  expectVerificationError(
    await verify({ ...scene, previousContainerPath: [verified(state, "a9")] }),
    "missing_dependency",
  );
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
    const evidence = containerAccessManifestEvidence(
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
  // Past the bound by more than the fillers' grants, nothing crosses.
  const over = await verify(await sceneNearTheBound(-1000));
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
