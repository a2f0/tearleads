import { deriveOrganizationMetadataContainerSystemSlot } from "../../organization/organizationSystemSlot";
import {
  ALICE_POLICY,
  CHILD,
  EVENT_HASH,
  eventOf,
  expecting,
  GROUP,
  key1,
  type NamedScene,
  ROOT,
  type Scene,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
  policyOf,
  rootState,
  SLOT,
  userHead,
  verified,
} from "./containerAccessVectors.testFixtures";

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

const childBody = {
  ...rootBody,
  parentContainerId: rootState.containerId,
  parentManifestHash: ROOT.manifestHash,
};

const groupBody = {
  ...rootBody,
  directGrants: [grant("group", "group-1")],
  referencedPrincipalHeads: [GROUP],
  referencedUserDeviceHeads: [],
};

const created = (body: Scene, fields: Scene = {}): Scene => ({
  event: eventOf(body, {
    objectId: "container-new",
    previousManifestHash: null,
    ...fields,
  }),
  expectedManifestHash: hash("00"),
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

const under = (body: Scene, path: readonly unknown[] | undefined): Scene => ({
  ...created(body),
  parentContainerPath: path,
});

const olderGroup = groupHead("group-1", { version: 2, stateHash: hash("a0") });

const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
  organizationId: ORGANIZATION,
});
const slotBody = { ...childBody, systemSlot: SLOT };
const otherOrganization = verified(
  { ...rootState, organizationId: "organization-2" },
  "a1",
);
const slotRoot = verified({ ...rootState, systemSlot: metadataSlot }, "a1");
const writerRoot = verified(
  { ...rootState, directGrants: [grant("user", "alice", "write")] },
  "a1",
);
const readerRoot = verified(
  { ...rootState, directGrants: [grant("user", "alice", "read")] },
  "a1",
);
/** Scenes of `container.create`. */
export const CREATE_SCENES: NamedScene[] = [
  ["a root", await expecting(created(rootBody), stateOf(rootBody))],
  ["a root and another expected hash", created(rootBody)],
  [
    "a root with an expected hash that is no string",
    { ...created(rootBody), expectedManifestHash: 1 },
  ],
  ["an event on a document", created(rootBody, { objectKind: "document" })],
  [
    "an event of another type",
    created(rootBody, { eventType: "container.grant" }),
  ],
  [
    "a bad body on a document",
    created({ ...rootBody, extra: 1 }, { objectKind: "document" }),
  ],
  [
    "a document event of another type",
    created(rootBody, { objectKind: "blob", eventType: "container.move" }),
  ],
  [
    "a create after a manifest",
    { ...created(rootBody), previousManifest: ROOT },
  ],
  [
    "a create whose event has a predecessor",
    created(rootBody, { previousManifestHash: hash("b1") }),
  ],
  ["a root with a parent path", under(rootBody, [ROOT])],
  [
    "a root with an empty parent path",
    await expecting(under(rootBody, []), stateOf(rootBody)),
  ],
  [
    "a root its signer only writes",
    created({ ...rootBody, directGrants: [grant("user", "alice", "write")] }),
  ],
  [
    "a root granted to another user",
    created({
      ...rootBody,
      directGrants: [grant("user", "bob")],
      referencedUserDeviceHeads: [userHead("bob")],
    }),
  ],
  [
    "a root with a parent path its signer does not administer",
    under({ ...rootBody, directGrants: [grant("user", "alice", "read")] }, [
      ROOT,
    ]),
  ],
  [
    "a root granted to its signer's group",
    await expecting(
      { ...created(groupBody), principalPolicies: [ALICE_POLICY] },
      stateOf(groupBody),
    ),
  ],
  ["a root granted to a group without its policy", created(groupBody)],
  [
    "a root granted to a group its signer is not in",
    { ...created(groupBody), principalPolicies: [policyOf(GROUP, ["bob"])] },
  ],
  [
    "a root granted to a group at another state",
    {
      ...created(groupBody),
      principalPolicies: [policyOf(olderGroup, ["alice"])],
    },
  ],
  [
    "a root granted to a group its signer has left",
    await expecting(
      {
        ...created({ ...groupBody, referencedPrincipalHeads: [olderGroup] }),
        principalPolicies: [
          policyOf(
            GROUP,
            ["bob"],
            [
              {
                state: olderGroup,
                projection: [{ userId: "alice" }],
                grants: [],
              },
            ],
          ),
        ],
        authorizationMembership: "referenced",
      },
      stateOf({ ...groupBody, referencedPrincipalHeads: [olderGroup] }),
    ),
  ],
  [
    "a root granted to a group its signer has left, read now",
    {
      ...created({ ...groupBody, referencedPrincipalHeads: [olderGroup] }),
      principalPolicies: [
        policyOf(
          GROUP,
          ["bob"],
          [
            {
              state: olderGroup,
              projection: [{ userId: "alice" }],
              grants: [],
            },
          ],
        ),
      ],
    },
  ],
  [
    "a root with the metadata slot",
    await expecting(
      created({ ...rootBody, systemSlot: metadataSlot }),
      stateOf({ ...rootBody, systemSlot: metadataSlot }),
    ),
  ],
  ["a root with another slot", created({ ...rootBody, systemSlot: SLOT })],
  [
    "a child with the metadata slot",
    under({ ...childBody, systemSlot: metadataSlot }, [ROOT]),
  ],
  ["a child", await expecting(under(childBody, [ROOT]), stateOf(childBody))],
  [
    "a child its signer only writes under",
    await expecting(under(childBody, [writerRoot]), stateOf(childBody)),
  ],
  ["a child its signer only reads under", under(childBody, [readerRoot])],
  ["a child without its parent path", created(childBody)],
  ["a child with an empty parent path", under(childBody, [])],
  [
    "a child under another organization's parent",
    under(childBody, [otherOrganization]),
  ],
  [
    "a child that cites another parent manifest",
    under({ ...childBody, parentManifestHash: hash("c9") }, [ROOT]),
  ],
  [
    "a child that cites another parent",
    under({ ...childBody, parentContainerId: "container-other" }, [ROOT]),
  ],
  [
    "a child whose parent path does not start at a root",
    under(
      {
        ...childBody,
        parentContainerId: CHILD.state.containerId,
        parentManifestHash: CHILD.manifestHash,
      },
      [CHILD],
    ),
  ],
  [
    "a child whose parent path is not contiguous",
    under(
      {
        ...childBody,
        parentContainerId: "container-stray",
        parentManifestHash: hash("a8"),
      },
      [
        ROOT,
        verified(
          {
            ...CHILD.state,
            containerId: "container-stray",
            parentContainerId: "container-other",
          },
          "a8",
        ),
      ],
    ),
  ],
  [
    "a child whose parent path repeats a container",
    under(childBody, [ROOT, CHILD, ROOT]),
  ],
  [
    "a grandchild",
    await expecting(
      under(
        {
          ...childBody,
          parentContainerId: CHILD.state.containerId,
          parentManifestHash: CHILD.manifestHash,
        },
        [ROOT, CHILD],
      ),
      stateOf({
        ...childBody,
        parentContainerId: CHILD.state.containerId,
        parentManifestHash: CHILD.manifestHash,
      }),
    ),
  ],
  [
    "a child with a slot",
    await expecting(under(slotBody, [ROOT]), stateOf(slotBody)),
  ],
  [
    "a child with a slot its signer only writes under",
    under(slotBody, [writerRoot]),
  ],
  ["a child with a slot and no parent path", created(slotBody)],
  [
    "a child with a slot under a child",
    under(
      {
        ...slotBody,
        parentContainerId: CHILD.state.containerId,
        parentManifestHash: CHILD.manifestHash,
      },
      [ROOT, CHILD],
    ),
  ],
  [
    "a child with a slot under a path of one child",
    under(
      {
        ...slotBody,
        parentContainerId: CHILD.state.containerId,
        parentManifestHash: CHILD.manifestHash,
      },
      [CHILD],
    ),
  ],
  ["a child with a slot under a system root", under(slotBody, [slotRoot])],
  [
    "a child an event of another organization creates",
    {
      ...under(childBody, [ROOT]),
      event: eventOf(childBody, {
        objectId: "container-new",
        previousManifestHash: null,
        organizationId: "organization-2",
      }),
    },
  ],
  [
    "a child whose event names no container",
    {
      ...under(childBody, [ROOT]),
      event: eventOf(childBody, { objectId: "", previousManifestHash: null }),
    },
  ],
  [
    "a child whose event has a hash that is none",
    {
      ...under(childBody, [ROOT]),
      event: {
        ...eventOf(childBody, {
          objectId: "container-new",
          previousManifestHash: null,
        }),
        eventHash: "nope",
      },
    },
  ],
];
