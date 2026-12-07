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
  type History = { ids: unknown[]; manifests: unknown[][] };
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
  expect(cited.containerManifestHistory.ids).toEqual([ROOT_ID, ROOT_EPOCH_1]);
  expect(cited.containerManifestHistory.manifests).toEqual([
    [
      0,
      1,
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
    [0, 1, ROOT.manifestHash, 1],
  ]);
  const elsewhere = evidence(
    { ...grantedScene, keyEpoch: { ...ROOT_KEY_EPOCH, id: ROOT_EPOCH_2 } },
    "wraps",
  );
  expect(elsewhere.containerManifestHistory.manifests).toEqual([[0, 1]]);
  const apart = containerKekStateEvidence(
    grantedScene as unknown as VerifyContainerKekStateInput,
    ROOT_KEY_EPOCH,
    [],
    { publicKeyCrossesApart: true },
  ) as { containerManifest: Scene };
  expect(apart.containerManifest).not.toHaveProperty("containerKeyPublicKey");
});

test("a history of every manifest the API allows is verified in one call", async () => {
  // 4,096 manifests, the most a request names, of which 1,024 are at the
  // key epoch, the most the API lets one epoch have.
  const other = manifestOf(
    { ...rootKeyed, containerKeyEpochId: ROOT_EPOCH_2 },
    "00",
  );
  const history = [
    ROOT,
    ...Array.from({ length: 4095 }, (_, index) =>
      index < 1023
        ? manifestOf(
            { ...rootKeyed, epoch: index + 2 },
            (index + 256).toString(16).padStart(4, "0").slice(-2) +
              index.toString(16).padStart(4, "0").slice(0, 0),
            "container.grant",
          )
        : other,
    ).map((manifest, index) => ({
      ...manifest,
      manifestHash: index.toString(16).padStart(64, "0"),
    })),
  ];
  const requests = await requestsOf(async () => {
    const result = await verify({
      ...rootScene,
      containerManifest: manifestOf(
        { ...rootKeyed, epoch: 5000 },
        "a9",
        "container.grant",
      ),
      containerManifestHistory: history,
    });
    if (!result.ok) throw result.error;
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.length).toBeLessThan(MAX_KEYING_ARTIFACT_JSON_LENGTH / 2);
  // A manifest of another container among them is still found.
  const stray = manifestOf(
    { ...rootKeyed, containerId: "container-other" },
    "b9",
  );
  expectVerificationError(
    await verify({
      ...rootScene,
      containerManifestHistory: [...history, stray],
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

test("a parent's lineage crosses as its key epochs, however many manifests it has", async () => {
  const lineage = longLineage([ROOT_EPOCH_1, ROOT_EPOCH_2], 10_000);
  const head = lineage.at(-1);
  const scene: Scene = {
    ...pinnedScene,
    parentKekState: { ...REKEYED_KEK, accessManifestHash: head?.manifestHash },
    parentManifestHistory: lineage,
  };
  const evidence = containerKekStateEvidence(
    scene as unknown as VerifyContainerKekStateInput,
    at(scene, "keyEpoch"),
    at(scene, "wraps"),
  ) as {
    parentLineage: { complete: boolean; ids: unknown[]; runs: unknown[][] };
  };
  expect(evidence.parentLineage.complete).toBe(true);
  expect(evidence.parentLineage.ids).toEqual([
    ROOT_ID,
    ROOT_EPOCH_1,
    ROOT_EPOCH_2,
  ]);
  // Two runs, and the one the child is pinned to with what began it.
  expect(evidence.parentLineage.runs.map((run) => run.slice(0, 2))).toEqual([
    [0, 1],
    [0, 2],
  ]);
  expect(at(evidence.parentLineage.runs[0]?.[2] as Scene, "manifestHash")).toBe(
    ROOT.manifestHash,
  );
  expect(evidence.parentLineage.runs[1]).toHaveLength(2);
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

test("a principal head crosses with whether a verified policy holds its state", () => {
  const evidence = (principalPolicies: unknown) =>
    containerKekRecipientEvidence({
      ...childScene,
      principalPolicies,
    } as unknown as DeriveContainerKekRecipientTargetsInput) as {
      containerManifest: { recipients: { principals: unknown[] } };
      parentKekState: Scene;
    };
  expect(
    evidence([GROUP_POLICY]).containerManifest.recipients.principals,
  ).toEqual([[GROUP, true]]);
  expect(evidence([]).containerManifest.recipients.principals).toEqual([
    [GROUP, false],
  ]);
  // A verified state anchors a historical epoch; a cited binding does not.
  expect(at(evidence([]).parentKekState, "anchored")).toBe(true);
  const { accessManifestHash: _, ...binding } = ROOT_KEK;
  const cited = containerKekRecipientEvidence({
    ...childScene,
    parentKekState: binding,
  } as unknown as DeriveContainerKekRecipientTargetsInput) as {
    parentKekState: Scene;
  };
  expect(at(cited.parentKekState, "anchored")).toBe(false);
});
