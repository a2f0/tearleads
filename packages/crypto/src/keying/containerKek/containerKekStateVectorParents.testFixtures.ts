import {
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { computeContainerKeyEpochHash } from "./containerKek";
import type { ContainerKeyEpoch } from "./containerKekTypes";
import {
  ALICE_KEY,
  CHILD,
  CHILD_EPOCH_1,
  CHILD_ID,
  CHILD_KEY_EPOCH,
  CHILD_WRAPS,
  childManifest,
  childScene,
  epochOf,
  GROUP_WRAP,
  manifestOf,
  type NamedScene,
  PARENT_WRAP,
  pinnedScene,
  REKEYED,
  REKEYED_KEK,
  ROOT,
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
  ROOT_ID,
  ROOT_KEK,
  ROOT_KEY_EPOCH,
  rekeyedState,
  rootKeyed,
  rootScene,
  type Scene,
  userWrap,
} from "./containerKekVectors.testFixtures";

/*
 * Container KEK states a verifier refuses for where the container sits: its
 * parent's key state, the parent epoch it is pinned to, the signed citation
 * of its parent, and the history of its own manifests.
 */

/** The child's scene with another manifest of the child in place. */
const childWith = (state: Scene, scene: Scene = {}): Scene => {
  const manifest = childManifest(state);
  return { ...childScene, containerManifest: manifest, ...scene };
};

/** The child's scene over another signed history of its parent. */
const overParents = (
  parents: readonly unknown[],
  scene: Scene = {},
): Scene => ({
  ...childScene,
  parentManifestHistory: parents,
  ...scene,
});

const parentWith = (state: Scene) =>
  manifestOf({ ...rootKeyed, ...state }, "a1");

export const PARENT_SCENES: NamedScene[] = [
  [
    "a child without its parent's key state",
    { ...childScene, parentKekState: undefined },
  ],
  [
    "a child whose parent's key state is null",
    { ...childScene, parentKekState: null },
  ],
  [
    "a child with the key state of another container",
    { ...childScene, parentKekState: { ...ROOT_KEK, containerId: "other" } },
  ],
  [
    "a child pinned to another epoch than its parent's",
    {
      ...childScene,
      keyEpoch: { ...CHILD_KEY_EPOCH, parentContainerKeyEpochId: ROOT_EPOCH_2 },
    },
  ],
  [
    "a child whose key epoch names no parent epoch",
    {
      ...childScene,
      keyEpoch: { ...CHILD_KEY_EPOCH, parentContainerKeyEpochId: null },
    },
  ],
  [
    "a child whose parent's key state cites only a binding",
    {
      ...childScene,
      parentKekState: {
        containerId: ROOT_ID,
        containerKeyEpochId: ROOT_EPOCH_1,
        keyEpochHash: ROOT_KEK.keyEpochHash,
      },
    },
  ],
  [
    "a child whose parent's epoch hash is no hash",
    {
      ...childScene,
      parentKekState: { ...ROOT_KEK, keyEpochHash: "nope" },
      wraps: [
        CHILD_WRAPS[0],
        GROUP_WRAP,
        { ...PARENT_WRAP, recipientKeyFingerprint: "nope" },
      ],
    },
  ],
  ["a child without its parent's history", overParents([])],
  [
    "a child whose parent history is not given",
    { ...childScene, parentManifestHistory: undefined },
  ],
  [
    "a child that cites no manifest of its parent",
    childWith({ parentManifestHash: null }),
  ],
  [
    "a child whose event does not depend on its parent's manifest",
    {
      ...childScene,
      containerManifest: manifestOf(CHILD.state, "a2"),
    },
  ],
  [
    "a child whose parent had no key at the cited manifest",
    overParents([parentWith({ containerKeyEpochId: null })]),
  ],
  [
    "a child whose cited manifest is of another container",
    overParents([parentWith({ containerId: "container-other" })]),
  ],
  [
    "a child whose parent is of another organization",
    overParents([parentWith({ organizationId: `${ORGANIZATION}-other` })]),
  ],
  [
    "a child whose parent was at another epoch when it was cited",
    overParents([parentWith({ containerKeyEpochId: ROOT_EPOCH_2 })]),
  ],
  [
    "a child whose parent history holds the cited manifest twice",
    overParents([parentWith({ containerKeyEpochId: ROOT_EPOCH_2 }), ROOT]),
  ],
];

const pinnedWith = (scene: Scene): Scene => ({ ...pinnedScene, ...scene });
const third = manifestOf(
  {
    ...rekeyedState,
    epoch: 3,
    previousManifestHash: REKEYED.manifestHash,
    containerKeyEpochId: ROOT_EPOCH_1,
  },
  "a5",
  "container.rekey",
);
/** The root as a child of a grandparent that `GRAND` is the manifest of. */
const GRAND = manifestOf(
  {
    ...rootKeyed,
    containerId: "container-grand",
    containerKeyEpochId: ROOT_EPOCH_2,
  },
  "a6",
);
const nestedRoot = (dependencies: readonly unknown[], state: Scene = {}) =>
  manifestOf(
    {
      ...rootKeyed,
      parentContainerId: "container-grand",
      parentManifestHash: GRAND.manifestHash,
      ...state,
    },
    "a1",
    "container.create",
    dependencies,
  );

/** The hash of the root's first key epoch when the root has a parent. */
const NESTED_EPOCH_HASH = await computeContainerKeyEpochHash({
  ...ROOT_KEY_EPOCH,
  parentContainerKeyEpochId: ROOT_EPOCH_2,
} as unknown as ContainerKeyEpoch);

export const PINNED_SCENES: NamedScene[] = [
  ["a child pinned to an epoch its parent has left", pinnedScene],
  [
    "a child pinned to its parent's current epoch, read with history",
    { ...childScene, allowHistoricalParentEpoch: true },
  ],
  [
    "a child pinned to a left epoch, read without leave to",
    pinnedWith({ allowHistoricalParentEpoch: false }),
  ],
  [
    "a child pinned to a left epoch, read with a truthy leave",
    pinnedWith({ allowHistoricalParentEpoch: 1 }),
  ],
  [
    "a child pinned to a left epoch without its parent's history",
    pinnedWith({ parentManifestHistory: undefined }),
  ],
  [
    "a child pinned to a left epoch whose parent is only a binding",
    pinnedWith({
      parentKekState: {
        containerId: ROOT_ID,
        containerKeyEpochId: ROOT_EPOCH_2,
        keyEpochHash: hash("f2"),
      },
    }),
  ],
  [
    "a pinned child whose parent lineage lacks its head",
    pinnedWith({ parentManifestHistory: [ROOT] }),
  ],
  [
    "a pinned child whose parent lineage lacks its start",
    pinnedWith({ parentManifestHistory: [REKEYED] }),
  ],
  [
    "a pinned child whose parent lineage holds another container",
    pinnedWith({
      parentManifestHistory: [
        manifestOf({ ...rootKeyed, containerId: "container-other" }, "a1"),
        REKEYED,
      ],
    }),
  ],
  [
    "a pinned child whose parent lineage loops",
    pinnedWith({
      parentManifestHistory: [
        manifestOf(
          { ...rootKeyed, previousManifestHash: REKEYED.manifestHash },
          "a1",
        ),
        REKEYED,
      ],
    }),
  ],
  [
    "a pinned child whose parent returned to an epoch",
    pinnedWith({
      parentKekState: {
        ...REKEYED_KEK,
        accessManifestHash: third.manifestHash,
        containerKeyEpochId: ROOT_EPOCH_1,
      },
      keyEpoch: { ...CHILD_KEY_EPOCH, parentContainerKeyEpochId: ROOT_EPOCH_2 },
      parentManifestHistory: [ROOT, REKEYED, third],
    }),
  ],
  [
    "a child pinned to an epoch its parent never had",
    pinnedWith({
      keyEpoch: {
        ...CHILD_KEY_EPOCH,
        parentContainerKeyEpochId: CHILD_EPOCH_1,
      },
    }),
  ],
  [
    "a pinned child whose parent state is not its lineage's head",
    pinnedWith({
      parentKekState: {
        ...REKEYED_KEK,
        accessManifestHash: ROOT.manifestHash,
      },
    }),
  ],
  [
    "a pinned child whose parent lineage has a manifest without a key",
    pinnedWith({
      parentKekState: {
        ...REKEYED_KEK,
        accessManifestHash: hash("a7"),
      },
      parentManifestHistory: [
        ROOT,
        REKEYED,
        manifestOf(
          {
            ...rekeyedState,
            previousManifestHash: REKEYED.manifestHash,
            containerKeyEpochId: null,
          },
          "a7",
        ),
      ],
    }),
  ],
  [
    "a pinned child whose parent cites its own parent",
    pinnedWith({
      parentManifestHistory: [nestedRoot([GRAND.manifestHash]), REKEYED, GRAND],
      wraps: [
        CHILD_WRAPS[0],
        GROUP_WRAP,
        { ...PARENT_WRAP, recipientKeyFingerprint: NESTED_EPOCH_HASH },
      ],
    }),
  ],
  [
    "a pinned child whose wrap misses that its parent cites a parent",
    pinnedWith({
      parentManifestHistory: [nestedRoot([GRAND.manifestHash]), REKEYED, GRAND],
    }),
  ],
  [
    "a pinned child whose parent's own citation is unsigned",
    pinnedWith({
      parentManifestHistory: [nestedRoot([]), REKEYED, GRAND],
    }),
  ],
  [
    "a pinned child whose parent's own parent is unknown",
    pinnedWith({
      parentManifestHistory: [nestedRoot([GRAND.manifestHash]), REKEYED],
    }),
  ],
];

const other = manifestOf(
  { ...CHILD.state, containerId: "container-other" },
  "a8",
);

export const HISTORY_SCENES: NamedScene[] = [
  [
    "a history with a manifest of another container",
    { ...childScene, containerManifestHistory: [other] },
  ],
  [
    "a history that holds the current manifest",
    { ...childScene, containerManifestHistory: [CHILD] },
  ],
  [
    "a history that holds a manifest twice",
    {
      ...rootScene,
      containerManifestHistory: [ROOT],
    },
  ],
  [
    "a history with two manifests of another epoch under one hash",
    {
      ...rootScene,
      containerManifestHistory: [REKEYED, REKEYED],
    },
  ],
  [
    "a child whose history begins at another manifest of its epoch",
    (() => {
      const first = childManifest({ epoch: 1 }, "b2");
      const current = childManifest({
        epoch: 2,
        previousManifestHash: first.manifestHash,
      });
      return {
        ...childScene,
        containerManifest: current,
        containerManifestHistory: [first],
        keyEpoch: epochOf(first, { parentContainerKeyEpochId: ROOT_EPOCH_1 }),
        wraps: [
          userWrap(CHILD_EPOCH_1, ALICE_KEY, first),
          { ...GROUP_WRAP, wrapManifestHash: first.manifestHash },
          PARENT_WRAP,
        ],
      };
    })(),
  ],
  [
    "a child of a container that is not the one its state names",
    childWith({ parentContainerId: CHILD_ID }),
  ],
];
