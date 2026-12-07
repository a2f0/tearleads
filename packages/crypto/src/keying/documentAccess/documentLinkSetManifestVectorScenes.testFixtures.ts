import {
  hash,
  ORGANIZATION,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  CHILD,
  DOCUMENT,
  eventOf,
  expecting,
  FIRST,
  FORMER_MEMBER_POLICY,
  GROUPED,
  hashesOf,
  linkBody,
  linkSet,
  MEMBER_POLICY,
  manifestOf,
  type NamedScene,
  type Scene,
  SECOND,
  stateAfter,
  unlinkBody,
} from "./documentAccessVectors.testFixtures";

/*
 * The scenes of the link-set manifest vectors: a document's first link, a
 * second one, and an unlink, and the scenes among them a verifier accepts
 * once it is handed the hash of the manifest each derives.
 */

export const ids = (
  ...containers: readonly { state: { containerId: string } }[]
) => containers.map(({ state }) => state.containerId).sort();

/** The document's first link, into the first root. */
export const initial = (
  fields: Scene = {},
  eventFields: Scene = {},
  body: Scene | null = linkBody(FIRST),
): Scene => ({
  event: eventOf(body, {
    dependencyManifestHashes: [FIRST.manifestHash],
    ...eventFields,
  }),
  targetContainerPath: [FIRST],
  expectedManifestHash: hash("00"),
  ...fields,
});

export const LINKED = linkSet([FIRST]);
const BOTH = linkSet([FIRST, SECOND], "d2", {
  epoch: 2,
  previousManifestHash: LINKED.manifestHash,
});

/** A second link, into the second root, authorized through the first. */
export const linking = (
  fields: Scene = {},
  eventFields: Scene = {},
  body: Scene = linkBody(SECOND),
): Scene => ({
  event: eventOf(body, {
    previousManifestHash: LINKED.manifestHash,
    dependencyManifestHashes: hashesOf(FIRST, SECOND),
    ...eventFields,
  }),
  previousManifest: LINKED,
  authorizingContainerPaths: [[FIRST]],
  targetContainerPath: [SECOND],
  expectedManifestHash: hash("00"),
  ...fields,
});

/** The second root unlinked again, authorized through the first. */
export const unlinking = (
  fields: Scene = {},
  eventFields: Scene = {},
  body: Scene = unlinkBody(SECOND),
): Scene => ({
  event: eventOf(body, {
    previousManifestHash: BOTH.manifestHash,
    dependencyManifestHashes: hashesOf(FIRST, SECOND),
    ...eventFields,
  }),
  previousManifest: BOTH,
  authorizingContainerPaths: [[FIRST]],
  targetContainerPath: [SECOND],
  expectedManifestHash: hash("00"),
  ...fields,
});

export const rewrap = (containers: readonly unknown[], fields: Scene = {}) => ({
  blobId: "blob-1",
  contentKeyEpoch: 1,
  targets: containers.map((containerId) => ({
    bindingId: "binding-1",
    documentId: DOCUMENT,
    containerId,
    containerManifestHash: hash("c1"),
    containerKeyEpochId: "key-epoch-1",
    containerKeyEpoch: 1,
    wrappedKey: "wrapped",
    wrappingMetadata: { suite: "test" },
    ...fields,
  })),
});

const checkpoint = (fields: Scene = {}) => ({
  objectKind: "document",
  objectId: DOCUMENT,
  organizationId: ORGANIZATION,
  epoch: 1,
  manifestHash: hash("c0"),
  ...fields,
});

export const FOREIGN_CHILD = verified(
  {
    ...CHILD.state,
    containerId: "container-foreign-child",
    organizationId: "organization-2",
  },
  "a8",
);

const INITIAL_STATE = stateAfter(null, ids(FIRST));
const LINKED_STATE = stateAfter(LINKED, ids(FIRST, SECOND));
const UNLINKED_STATE = stateAfter(BOTH, ids(FIRST));

/** A scene and the state its event leaves the document's link set in. */
type Derived = readonly [string, Scene, Scene];

/** First links: their manifests, their checkpoints, and their paths. */
function firstLinks(initialManifest: Scene): Derived[] {
  const grouped = initial(
    { targetContainerPath: [GROUPED], principalPolicies: [MEMBER_POLICY] },
    { dependencyManifestHashes: [GROUPED.manifestHash] },
    linkBody(GROUPED),
  );
  const groupedState = stateAfter(null, ids(GROUPED));
  return [
    ["a first link", initial(), INITIAL_STATE],
    [
      "a first link with its manifest",
      initial({ manifest: initialManifest }),
      INITIAL_STATE,
    ],
    [
      "a first link with a manifest of another epoch",
      initial({ manifest: { ...initialManifest, epoch: 9 } }),
      INITIAL_STATE,
    ],
    [
      "a first link with a manifest that is no object",
      initial({ manifest: 1 }),
      INITIAL_STATE,
    ],
    [
      "a first link with a manifest that is null",
      initial({ manifest: null }),
      INITIAL_STATE,
    ],
    [
      "a first link with no checkpoint",
      initial({ localCheckpoint: null }),
      INITIAL_STATE,
    ],
    [
      "a first link behind its checkpoint",
      initial({ localCheckpoint: checkpoint({ epoch: 5 }) }),
      INITIAL_STATE,
    ],
    [
      "a first link beside its checkpoint",
      initial({ localCheckpoint: checkpoint() }),
      INITIAL_STATE,
    ],
    [
      "a first link with a checkpoint of another document",
      initial({ localCheckpoint: checkpoint({ objectId: "document-2" }) }),
      INITIAL_STATE,
    ],
    [
      "a first link with a checkpoint that is no object",
      initial({ localCheckpoint: 1 }),
      INITIAL_STATE,
    ],
    [
      "a first link through a child's parent",
      initial(
        { targetContainerPath: [FIRST, CHILD] },
        { dependencyManifestHashes: hashesOf(FIRST, CHILD) },
        linkBody(CHILD),
      ),
      stateAfter(null, ids(CHILD)),
    ],
    ["a first link through a group", grouped, groupedState],
    [
      "a first link through a group without its policy",
      { ...grouped, principalPolicies: [] },
      groupedState,
    ],
    [
      "a first link through a group the signer left",
      { ...grouped, principalPolicies: [FORMER_MEMBER_POLICY] },
      groupedState,
    ],
    [
      "a first link through a group as it was cited",
      {
        ...grouped,
        principalPolicies: [FORMER_MEMBER_POLICY],
        authorizationMembership: "referenced",
      },
      groupedState,
    ],
  ];
}

/** Second links and an unlink. */
function laterEvents(): Derived[] {
  const withRewraps = linking(
    {},
    {},
    {
      ...linkBody(SECOND),
      blobRewraps: [rewrap(ids(FIRST, SECOND))],
    },
  );
  const viaGroup = linking(
    {
      previousManifest: linkSet([GROUPED]),
      authorizingContainerPaths: [[GROUPED]],
      authorizationMembership: "referenced",
      principalPolicies: [FORMER_MEMBER_POLICY],
    },
    {
      dependencyManifestHashes: hashesOf(GROUPED, SECOND),
    },
  );
  return [
    ["a second link", linking(), LINKED_STATE],
    ["a second link with rewraps", withRewraps, LINKED_STATE],
    [
      "a second link through a group as it was cited",
      viaGroup,
      stateAfter(linkSet([GROUPED]), ids(GROUPED, SECOND)),
    ],
    [
      "a second link through a group the signer left",
      { ...viaGroup, authorizationMembership: "current" },
      stateAfter(linkSet([GROUPED]), ids(GROUPED, SECOND)),
    ],
    [
      "a second link behind its checkpoint's predecessor",
      linking({ localCheckpoint: checkpoint() }),
      LINKED_STATE,
    ],
    ["an unlink", unlinking(), UNLINKED_STATE],
  ];
}

export async function acceptedScenes(): Promise<NamedScene[]> {
  const initialManifest = await manifestOf(INITIAL_STATE);
  const scenes = [...firstLinks({ ...initialManifest }), ...laterEvents()];
  return Promise.all(
    scenes.map(
      async ([name, scene, state]) =>
        [name, await expecting(scene, state)] as const,
    ),
  );
}
