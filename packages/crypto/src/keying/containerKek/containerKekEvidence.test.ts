import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  hash,
  KEY_1,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerKekState } from "./containerKek";
import {
  containerKekRecipientEvidence,
  containerKekStateEvidence,
} from "./containerKekEvidence";
import type {
  DeriveContainerKekRecipientTargetsInput,
  VerifyContainerKekStateInput,
} from "./containerKekTypes";
import {
  ALICE,
  BOB_WRAP,
  childScene,
  GROUP,
  GROUP_POLICY,
  grantedScene,
  manifestOf,
  pinnedScene,
  REKEYED_KEK,
  ROOT,
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
  ROOT_ID,
  ROOT_KEK,
  ROOT_WRAP,
  rootKeyed,
  rootScene,
  type Scene,
} from "./containerKekVectors.testFixtures";

/*
 * What `@tearleads/core` is handed of the verified values a container KEK
 * verifier holds: as little of each manifest as the core reads of it, so
 * that a history of any length the API allows, and a parent's lineage of
 * any length, cross in one call.
 */

afterEach(() => {
  mock.restore();
});

const verify = (scene: Scene) =>
  verifyContainerKekState(scene as unknown as VerifyContainerKekStateInput);

/** The text of every request the core is sent while `run` runs. */
async function requestsOf(run: () => Promise<unknown>): Promise<string[]> {
  const requests: string[] = [];
  const { dispatch } = defaultCoreTransport;
  // The transport reuses its request buffer, so a request is read as it is
  // sent and not afterwards.
  spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
    requests.push(Buffer.from(request).toString("latin1"));
    return dispatch.call(defaultCoreTransport, request);
  });
  await run();
  mock.restore();
  return requests;
}

const { keyEpoch: ROOT_KEY_EPOCH } = rootScene as { keyEpoch: Scene };
/** One property of a value a test reads back as it crossed. */
const at = (value: Scene | undefined, key: string): unknown =>
  value === undefined ? undefined : Reflect.get(value, key);

test("a manifest of the history crosses as little as the core reads of it", () => {
  type History = { containerIds: unknown[]; manifests: unknown[] };
  const evidence = (scene: Scene, wraps: unknown) =>
    containerKekStateEvidence(
      scene as unknown as VerifyContainerKekStateInput,
      at(scene, "keyEpoch"),
      wraps,
    ) as { containerManifest: Scene; containerManifestHistory: History };
  const cited = evidence(grantedScene, [ROOT_WRAP, BOB_WRAP]);
  expect(at(cited.containerManifest, "containerKeyPublicKey")).toBe(KEY_1);
  expect(at(cited.containerManifest, "recipients")).toBeDefined();
  // The first manifest began the key epoch and a wrap was made at it, so it
  // crosses with what its event signed and with its recipients.
  expect(cited.containerManifestHistory.containerIds).toEqual([ROOT_ID]);
  expect(cited.containerManifestHistory.manifests).toEqual([
    [
      0,
      ROOT.manifestHash,
      1,
      {
        creation: {
          eventType: "container.create",
          eventHash: ROOT.event.eventHash,
          organizationId: "organization-1",
          parentContainerId: null,
          parentManifestHash: null,
          dependencyManifestHashes: [],
          parentCitation: undefined,
        },
        parentContainerId: null,
        recipients: {
          directGrants: [["user", "alice"]],
          principals: [],
          userDeviceHeads: [ALICE],
        },
      },
    ],
  ]);
  // One no wrap names, and that the key epoch did not begin at, crosses as
  // its hash and epoch; one at another key epoch as its two ids only.
  const unnamed = evidence(
    {
      ...grantedScene,
      keyEpoch: { ...ROOT_KEY_EPOCH, createdByManifestHash: hash("00") },
    },
    [BOB_WRAP],
  );
  expect(unnamed.containerManifestHistory.manifests).toEqual([
    [0, ROOT.manifestHash, 1],
  ]);
  const elsewhere = evidence(
    { ...grantedScene, keyEpoch: { ...ROOT_KEY_EPOCH, id: ROOT_EPOCH_2 } },
    "wraps",
  );
  expect(elsewhere.containerManifestHistory.manifests).toEqual([0]);
  const apart = containerKekStateEvidence(
    grantedScene as unknown as VerifyContainerKekStateInput,
    ROOT_KEY_EPOCH,
    [],
    { publicKeyCrossesApart: true },
  ) as { containerManifest: Scene };
  expect(apart.containerManifest).not.toHaveProperty("containerKeyPublicKey");
});

test("a history crosses as its manifests at the key epoch, however long it is", async () => {
  // 1,024 manifests at the key epoch, the most the API lets one epoch have,
  // after 20,000 at as many earlier epochs.
  const earlier = Array.from({ length: 20_000 }, (_, index) =>
    manifestOf(
      { ...rootKeyed, containerKeyEpochId: `earlier-epoch-${index}` },
      "00",
    ),
  );
  const atEpoch = Array.from({ length: 1023 }, (_, index) => ({
    ...manifestOf({ ...rootKeyed, epoch: index + 2 }, "00", "container.grant"),
    manifestHash: index.toString(16).padStart(64, "0"),
  }));
  const history = [...earlier, ROOT, ...atEpoch];
  const scene: Scene = {
    ...rootScene,
    containerManifest: manifestOf(
      { ...rootKeyed, epoch: 5000 },
      "a9",
      "container.grant",
    ),
    containerManifestHistory: history,
  };
  const evidence = containerKekStateEvidence(
    scene as unknown as VerifyContainerKekStateInput,
    at(scene, "keyEpoch"),
    at(scene, "wraps"),
  ) as { containerManifestHistory: { manifests: unknown[] } };
  // The 20,000 are one mark; each of the 1,024 is itself.
  expect(evidence.containerManifestHistory.manifests).toHaveLength(1025);
  expect(evidence.containerManifestHistory.manifests[0]).toBe(0);
  const requests = await requestsOf(async () => {
    const result = await verify(scene);
    if (!result.ok) throw result.error;
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.length).toBeLessThan(MAX_KEYING_ARTIFACT_JSON_LENGTH / 4);
  // A manifest of another container among them is still found.
  const stray = manifestOf(
    { ...rootKeyed, containerId: "container-other", containerKeyEpochId: "x" },
    "b9",
  );
  expectVerificationError(
    await verify({
      ...scene,
      containerManifestHistory: [...earlier, stray, ROOT, ...atEpoch],
    }),
    "object_mismatch",
  );
});

/** The root's lineage: `length` manifests at each of `epochIds` in turn. */
function longLineage(epochIds: readonly string[], length: number) {
  const lineage: ReturnType<typeof manifestOf>[] = [];
  for (const [run, containerKeyEpochId] of epochIds.entries()) {
    for (let index = 0; index < length; index += 1) {
      const position = run * length + index;
      lineage.push({
        ...manifestOf(
          {
            ...rootKeyed,
            containerKeyEpochId,
            eventHash: position === 0 ? ROOT.event.eventHash : hash("e7"),
            previousManifestHash:
              position === 0
                ? null
                : (position - 1).toString(16).padStart(64, "0"),
          },
          "00",
          index === 0 && run > 0 ? "container.rekey" : "container.grant",
        ),
        manifestHash:
          position === 0
            ? ROOT.manifestHash
            : position.toString(16).padStart(64, "0"),
      });
    }
  }
  // The second manifest follows the first, whose hash is the root's.
  const [, second] = lineage;
  if (second) {
    second.manifest = { previousManifestHash: ROOT.manifestHash };
  }
  return lineage;
}

type Lineage = {
  complete: boolean;
  containerIds: unknown[];
  epochs: unknown[];
  headEpochId: unknown;
  pinned: Scene | undefined;
};

/** A child pinned to the root's first epoch, over `lineage` of the root. */
function pinnedOver(lineage: ReturnType<typeof longLineage>, head: string) {
  const scene: Scene = {
    ...pinnedScene,
    parentKekState: {
      ...REKEYED_KEK,
      accessManifestHash: lineage.at(-1)?.manifestHash,
      containerKeyEpochId: head,
    },
    parentManifestHistory: lineage,
  };
  const evidence = containerKekStateEvidence(
    scene as unknown as VerifyContainerKekStateInput,
    at(scene, "keyEpoch"),
    at(scene, "wraps"),
  ) as { parentLineage: Lineage };
  return { scene, shape: evidence.parentLineage };
}

test("a parent's lineage crosses as one count, however many manifests and epochs it has", async () => {
  // Every key epoch a container may have, three manifests at each.
  const epochIds = [
    ROOT_EPOCH_1,
    ...Array.from({ length: 65_535 }, (_, index) => `later-epoch-${index}`),
  ];
  const lineage = longLineage(epochIds, 3);
  const { scene, shape } = pinnedOver(lineage, "later-epoch-65534");
  expect(shape.complete).toBe(true);
  expect(shape.containerIds).toEqual([ROOT_ID]);
  expect(shape.epochs).toEqual([65_536]);
  expect(shape.headEpochId).toBe("later-epoch-65534");
  expect(at(shape.pinned, "position")).toBe(0);
  expect(at(shape.pinned, "manifestHash")).toBe(ROOT.manifestHash);
  const requests = await requestsOf(async () => {
    const result = await verify(scene);
    if (!result.ok) throw result.error;
  });
  expect(requests).toHaveLength(1);
  // A lineage that does not reach its first manifest is refused there.
  const broken = await verify({
    ...scene,
    parentManifestHistory: lineage.filter((_, index) => index !== 5000),
  });
  expect(broken.ok ? "" : broken.error.message).toBe(
    "historical parent KEK requires its complete verified lineage",
  );
});

test("a lineage that returns to an epoch, or has manifests without a key, crosses as that", async () => {
  const returned = pinnedOver(
    longLineage([ROOT_EPOCH_1, ROOT_EPOCH_2, "third", ROOT_EPOCH_2], 2),
    ROOT_EPOCH_2,
  );
  // Three new epochs, then the second of them again.
  expect(returned.shape.epochs).toEqual([3, [1]]);
  const refused = await verify(returned.scene);
  expect(refused.ok ? "" : refused.error.message).toBe(
    "parent lineage reuses a KEK epoch",
  );
  // Manifests without a key between two at one epoch do not end that epoch.
  const keyless = longLineage([ROOT_EPOCH_1, ROOT_EPOCH_2], 4);
  for (const index of [5, 6]) {
    const manifest = keyless[index];
    if (manifest)
      manifest.state = { ...manifest.state, containerKeyEpochId: null };
  }
  const gapped = pinnedOver(keyless, ROOT_EPOCH_2);
  expect(gapped.shape.epochs).toEqual([2, null]);
  expect((await verify(gapped.scene)).ok).toBe(true);
});

test("no lineage is gathered where the core reads none", () => {
  const lineageOf = (scene: Scene) =>
    (
      containerKekStateEvidence(
        scene as unknown as VerifyContainerKekStateInput,
        at(scene, "keyEpoch"),
        at(scene, "wraps"),
      ) as { parentLineage: unknown; hasParentHistory: boolean }
    ).parentLineage;
  expect(lineageOf(pinnedScene)).toBeDefined();
  // Not allowed, pinned to the current epoch, no history, or no state to
  // walk from.
  expect(
    lineageOf({ ...pinnedScene, allowHistoricalParentEpoch: false }),
  ).toBeUndefined();
  expect(
    lineageOf({ ...childScene, allowHistoricalParentEpoch: true }),
  ).toBeUndefined();
  expect(
    lineageOf({ ...pinnedScene, parentManifestHistory: undefined }),
  ).toBeUndefined();
  const { accessManifestHash: _, ...binding } = REKEYED_KEK;
  expect(
    lineageOf({ ...pinnedScene, parentKekState: binding }),
  ).toBeUndefined();
});

test("a principal head crosses raw beside stripped verified policy heads", () => {
  const evidence = (principalPolicies: unknown) =>
    containerKekRecipientEvidence({
      ...childScene,
      principalPolicies,
    } as unknown as DeriveContainerKekRecipientTargetsInput) as {
      containerManifest: { recipients: { principals: unknown[] } };
      parentKekState: Scene;
      principalPolicies?: unknown;
    };
  const withPolicy = evidence([GROUP_POLICY]);
  expect(withPolicy.containerManifest.recipients.principals).toEqual([GROUP]);
  expect(withPolicy.principalPolicies).toEqual([
    { current: GROUP, history: [] },
  ]);
  const withoutPolicy = evidence([]);
  expect(withoutPolicy.containerManifest.recipients.principals).toEqual([
    GROUP,
  ]);
  expect(withoutPolicy.principalPolicies).toBeUndefined();
  // A verified state anchors a historical epoch; a cited binding does not.
  expect(at(withoutPolicy.parentKekState, "anchored")).toBe(true);
  const { accessManifestHash: _, ...binding } = ROOT_KEK;
  const cited = containerKekRecipientEvidence({
    ...childScene,
    parentKekState: binding,
  } as unknown as DeriveContainerKekRecipientTargetsInput) as {
    parentKekState: Scene;
  };
  expect(at(cited.parentKekState, "anchored")).toBe(false);
});
