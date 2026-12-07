import {
  after,
  cited,
  forged,
  move,
  moved,
  OTHER,
  rekey,
  revokeBob,
  underRoot,
} from "./containerAccessManifestVectorChangeBodies.testFixtures";
import {
  ALICE_POLICY,
  CHILD,
  childAfter,
  childState,
  expecting,
  GROUP,
  GROUP_ROOT,
  key2,
  manifestOf,
  type NamedScene,
  noKey,
  onChild,
  onRoot,
  ROOT,
  rootAfter,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  hash,
  KEY_1,
  rootState,
  SLOT,
  userHead,
  verified,
} from "./containerAccessVectors.testFixtures";

const revokeChild = { ...revokeBob, ...underRoot };
const reader = verified(
  { ...rootState, directGrants: [grant("user", "alice", "read")] },
  "a1",
);
export const ROTATION_SCENES: NamedScene[] = [
  [
    "a revoke its signer may not make",
    onRoot(revokeBob, { signerUserId: "bob" }),
  ],
  ["a revoke without a key", onRoot({ ...revokeBob, ...noKey })],
  [
    "a revoke under the same key epoch",
    onRoot({ ...revokeBob, containerKeyEpochId: "key-epoch-1" }),
  ],
  [
    "a revoke under the same key",
    onRoot({ ...revokeBob, containerKeyPublicKey: KEY_1 }),
  ],
  [
    "a revoke of a root that cites a parent",
    onRoot({ ...revokeBob, ...underRoot }),
  ],
  ["a revoke of a child that cites no parent", onChild(revokeBob, cited)],
  [
    "a revoke of a child with a path of one",
    { ...onChild(revokeChild, cited), previousContainerPath: [CHILD] },
  ],
  [
    "a revoke of a child that cites another parent manifest",
    onChild({ ...revokeChild, parentManifestHash: hash("c9") }, cited),
  ],
  [
    "a revoke of a child that does not depend on its parent",
    onChild(revokeChild),
  ],
  [
    "a revoke of a child under another organization's parent",
    {
      ...onChild(revokeChild, cited),
      previousContainerPath: [
        verified({ ...rootState, organizationId: "organization-2" }, "a1"),
        CHILD,
      ],
    },
  ],
  [
    "a revoke that leaves a user's head behind",
    onRoot({
      ...revokeBob,
      referencedUserDeviceHeads: [userHead("alice"), userHead("bob")],
    }),
  ],
  [
    "a revoke that drops a user's head",
    onRoot({ ...revokeBob, referencedUserDeviceHeads: [] }),
  ],
  ["a rekey its signer may not make", after(reader, rekey)],
  [
    "a rekey under the same key epoch",
    onRoot({ ...rekey, containerKeyEpochId: "key-epoch-1" }),
  ],
  [
    "a rekey under the same key",
    onRoot({ ...rekey, containerKeyPublicKey: KEY_1 }),
  ],
  ["a rekey of a root that cites a parent", onRoot({ ...rekey, ...underRoot })],
  [
    "a rekey of a child that cites no parent",
    onChild(
      {
        ...rekey,
        referencedUserDeviceHeads: childState.referencedUserDeviceHeads,
      },
      cited,
    ),
  ],
  [
    "a rekey that cites a principal without a grant",
    onRoot({ ...rekey, referencedPrincipalHeads: [GROUP] }),
  ],
  [
    "a rekey that drops a user's head",
    onRoot({ ...rekey, referencedUserDeviceHeads: [] }),
  ],
  [
    "a rekey after a state with a bad grant",
    forged({ directGrants: [grant("user", "alice"), 1] }, rekey),
  ],
  [
    "a move of a root",
    {
      ...onRoot({ ...move, referencedUserDeviceHeads: [userHead("alice")] }),
      destinationParentContainerPath: [OTHER],
    },
  ],
  [
    "a move of a system container",
    {
      ...moved(move, [OTHER]),
      previousManifest: verified({ ...childState, systemSlot: SLOT }, "a2"),
    },
  ],
  [
    "a move its signer may not make",
    {
      ...onChild(move, { signerUserId: "bob" }),
      destinationParentContainerPath: [OTHER],
    },
  ],
  [
    "a move to nowhere",
    moved({ ...move, parentContainerId: null, parentManifestHash: null }, [
      OTHER,
    ]),
  ],
  ["a move without its destination", moved(move, undefined)],
  ["a move to an empty destination", moved(move, [])],
  [
    "a move to another organization",
    moved(move, [
      verified({ ...OTHER.state, organizationId: "organization-2" }, "a4"),
    ]),
  ],
  [
    "a move that cites another destination manifest",
    moved({ ...move, parentManifestHash: hash("c9") }, [OTHER]),
  ],
  [
    "a move to a destination its signer only reads",
    moved(move, [
      verified(
        { ...OTHER.state, directGrants: [grant("user", "alice", "read")] },
        "a4",
      ),
    ]),
  ],
  [
    "a move to a destination that is no root",
    moved(move, [
      verified(
        {
          ...OTHER.state,
          parentContainerId: "p",
          parentManifestHash: hash("c1"),
        },
        "a4",
      ),
    ]),
  ],
  [
    "a move into itself",
    moved(
      {
        ...move,
        parentContainerId: childState.containerId,
        parentManifestHash: CHILD.manifestHash,
      },
      [ROOT, CHILD],
    ),
  ],
  [
    "a move under the same key epoch",
    moved({ ...move, containerKeyEpochId: "key-epoch-1" }, [OTHER]),
  ],
  [
    "a move under the same key",
    moved({ ...move, containerKeyPublicKey: KEY_1 }, [OTHER]),
  ],
  [
    "a move that drops a user's head",
    moved({ ...move, referencedUserDeviceHeads: [userHead("alice")] }, [OTHER]),
  ],
];

const withoutBob = childAfter({
  ...key2,
  directGrants: [grant("user", "alice")],
  referencedUserDeviceHeads: [userHead("alice")],
});
const revokedGroup = after(
  GROUP_ROOT,
  {
    ...revokeBob,
    subjectType: "group",
    subjectId: "group-1",
    referencedUserDeviceHeads: [],
  },
  {
    previousManifestHash: GROUP_ROOT.manifestHash,
  },
);
const supplied = await expecting(onRoot(rekey), rootAfter(key2));
const derived = await manifestOf(rootAfter(key2));
export const ROTATION_ACCEPTED: NamedScene[] = [
  [
    "a revoke of a user",
    await expecting(onChild(revokeChild, cited), withoutBob),
  ],
  [
    "a revoke of a user without a grant",
    await expecting(onRoot(revokeBob), rootAfter(key2)),
  ],
  [
    "a revoke of the last group by its member",
    await expecting(
      { ...revokedGroup, principalPolicies: [ALICE_POLICY] },
      {
        ...rootAfter(key2),
        previousManifestHash: GROUP_ROOT.manifestHash,
        directGrants: [],
        referencedUserDeviceHeads: [],
      },
    ),
  ],
  ["a rekey", supplied],
  [
    "a rekey of a child",
    await expecting(
      onChild(
        {
          ...rekey,
          ...underRoot,
          referencedUserDeviceHeads: childState.referencedUserDeviceHeads,
        },
        cited,
      ),
      childAfter(key2),
    ),
  ],
  [
    "a rekey by a writer",
    await expecting(
      onChild(
        {
          ...rekey,
          ...underRoot,
          referencedUserDeviceHeads: childState.referencedUserDeviceHeads,
        },
        { ...cited, signerUserId: "bob" },
      ),
      childAfter(key2),
    ),
  ],
  [
    "a move",
    await expecting(
      moved(move, [OTHER]),
      childAfter({
        ...key2,
        parentContainerId: "container-other",
        parentManifestHash: OTHER.manifestHash,
      }),
    ),
  ],
  ["a rekey and its manifest", { ...supplied, manifest: derived }],
  ["a rekey and a null manifest", { ...supplied, manifest: null }],
  [
    "a rekey and another manifest",
    { ...supplied, manifest: { ...derived, epoch: 3 } },
  ],
  [
    "a rekey and a manifest that is none",
    { ...supplied, manifest: { ...derived, version: 2 } },
  ],
  [
    "a rekey and a manifest with a bad user head",
    { ...supplied, manifest: { ...derived, referencedUserDeviceHeads: [1] } },
  ],
  [
    "a rekey, another expected hash, and a manifest that is none",
    { ...supplied, expectedManifestHash: hash("00"), manifest: 1 },
  ],
];
