import {
  hash,
  ORGANIZATION,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  CHILD,
  DOCUMENT,
  FIRST,
  FORMER_MEMBER_POLICY,
  GROUPED,
  hashesOf,
  linkSet,
  MEMBER_POLICY,
  READER,
  type Scene,
  SECOND,
} from "../documentAccess/documentAccessVectors.testFixtures";

/*
 * The scenes of the write header vectors: a header a writer signed for a
 * document or a blob, and what its verifier is handed beside it. Nothing
 * here is signed: every signature is said to verify, or said not to.
 */

interface Container {
  readonly state: { readonly containerId: string };
  readonly manifestHash: string;
}

export const LINKED = linkSet([FIRST]);
export const TARGET_HASH = hash("77");
const BLOB_MANIFEST_HASH = hash("b7");

const targetsOf = (containers: readonly Container[]) =>
  containers.map(({ state, manifestHash }) => ({
    bindingId: "binding-1",
    documentId: DOCUMENT,
    containerId: state.containerId,
    containerManifestHash: manifestHash,
    containerKeyEpochId: "key-epoch-1",
    containerKeyEpoch: 1,
  }));

const documentTargets = (
  containers: readonly Container[] = [FIRST],
  fields: Scene = {},
): Scene => ({
  documentId: DOCUMENT,
  linkSetManifestHash: LINKED.manifestHash,
  documentKeyTargetHash: TARGET_HASH,
  targets: targetsOf(containers),
  ...fields,
});

export const blobTargets = (
  containers: readonly Container[] = [FIRST],
  fields: Scene = {},
): Scene => ({
  blobId: "blob-1",
  organizationId: ORGANIZATION,
  activeBindingIds: ["binding-1"],
  blobAccessManifestHash: BLOB_MANIFEST_HASH,
  blobKeyTargetHash: TARGET_HASH,
  targets: targetsOf(containers),
  ...fields,
});

/** One write header scene: the header's fields and the verifier's input. */
export interface HeaderScene {
  /** Fields that replace the header's own. */
  readonly header: Scene;
  /** What the verifier is handed beside the header and its writer's key. */
  readonly rest: Scene;
  readonly signatures: boolean;
}

export const scene = (
  rest: Scene = {},
  header: Scene = {},
  signatures = true,
): HeaderScene => ({ header, rest, signatures });

export const document = (
  authorization: Scene = {},
  rest: Scene = {},
): Scene => ({
  documentAuthorization: {
    documentManifest: LINKED,
    documentKekTargets: documentTargets(),
    authorizingContainerPaths: [[FIRST]],
    ...authorization,
  },
  ...rest,
});

export const blob = (authorization: Scene = {}, rest: Scene = {}): Scene => ({
  blobAuthorization: {
    blobKekTargets: blobTargets(),
    authorizingContainerPaths: [[FIRST]],
    ...authorization,
  },
  ...rest,
});

/** The fields of a header for the blob the blob targets are of. */
export const BLOB_HEADER = {
  objectKind: "blob",
  objectId: "blob-1",
  accessManifestHash: BLOB_MANIFEST_HASH,
};

const GROUP_LINKED = linkSet([GROUPED], "d4");
const grouped = ({
  authorizationMembership,
  ...authorization
}: Scene): HeaderScene =>
  scene(
    document(
      {
        documentManifest: GROUP_LINKED,
        documentKekTargets: documentTargets([GROUPED], {
          linkSetManifestHash: GROUP_LINKED.manifestHash,
        }),
        authorizingContainerPaths: [[GROUPED]],
        ...authorization,
      },
      authorizationMembership === undefined ? {} : { authorizationMembership },
    ),
    {
      accessManifestHash: GROUP_LINKED.manifestHash,
      dependencyManifestHashes: [GROUPED.manifestHash],
    },
  );

const FOREIGN_FIRST = verified(
  { ...FIRST.state, organizationId: "organization-2" },
  "a1",
);

export const DOCUMENT_SCENES: readonly (readonly [string, HeaderScene])[] = [
  ["a header", scene()],
  ["a header whose signature does not verify", scene({}, {}, false)],
  ["a document header", scene(document())],
  ["a blob header", scene(blob(), BLOB_HEADER)],
  [
    "a header held to what it says",
    scene({
      expectedAccessManifestHash: LINKED.manifestHash,
      expectedTargetHash: TARGET_HASH,
      expectedObject: {
        objectKind: "document",
        objectId: DOCUMENT,
        organizationId: ORGANIZATION,
      },
    }),
  ],
  [
    "a header held to its object without an organization",
    scene({
      expectedObject: { objectKind: "document", objectId: DOCUMENT },
    }),
  ],
  [
    "a document header through a child's parent",
    scene(
      document({
        documentManifest: linkSet([CHILD]),
        documentKekTargets: documentTargets([CHILD]),
        authorizingContainerPaths: [[FIRST, CHILD]],
      }),
      { dependencyManifestHashes: hashesOf(FIRST, CHILD) },
    ),
  ],
  [
    "a document header through a group",
    grouped({ principalPolicies: [MEMBER_POLICY] }),
  ],
  [
    "a document header through a group the writer left",
    grouped({ principalPolicies: [FORMER_MEMBER_POLICY] }),
  ],
  [
    "a document header through a group as it was cited",
    grouped({
      principalPolicies: [FORMER_MEMBER_POLICY],
      authorizationMembership: "referenced",
    }),
  ],
  [
    "a document header through one of two linked containers",
    scene(
      document({
        documentManifest: linkSet([FIRST, SECOND]),
        documentKekTargets: documentTargets([FIRST, SECOND]),
        authorizingContainerPaths: [[FIRST], [SECOND]],
      }),
      { dependencyManifestHashes: hashesOf(FIRST, SECOND) },
    ),
  ],
  [
    "a blob header through two targets of one container",
    scene(
      blob({
        blobKekTargets: blobTargets([FIRST, verified(FIRST.state, "af")]),
      }),
      BLOB_HEADER,
    ),
  ],
  [
    "a header of another nonce domain",
    scene({}, { nonceDomainHash: hash("00") }),
  ],
  [
    "a header of another writer key",
    scene({}, { writerKeyFingerprint: hash("00") }),
  ],
  [
    "another access manifest than expected",
    scene({ expectedAccessManifestHash: hash("d9") }),
  ],
  ["another target than expected", scene({ expectedTargetHash: hash("d9") })],
  [
    "another target and another object than expected",
    scene({
      expectedTargetHash: hash("d9"),
      expectedObject: { objectKind: "blob", objectId: DOCUMENT },
    }),
  ],
  [
    "another kind of object than expected",
    scene({ expectedObject: { objectKind: "blob", objectId: DOCUMENT } }),
  ],
  [
    "another object than expected",
    scene({ expectedObject: { objectKind: "document", objectId: "x" } }),
  ],
  [
    "another organization than expected",
    scene({
      expectedObject: {
        objectKind: "document",
        objectId: DOCUMENT,
        organizationId: "x",
      },
    }),
  ],
  ["an expected object that is null", scene({ expectedObject: null })],
  [
    "a blob header with a document's authorization",
    scene(document(), BLOB_HEADER),
  ],
  [
    "a document of another id",
    scene(
      document({
        documentManifest: linkSet([FIRST], "d1", { documentId: "x" }),
      }),
    ),
  ],
  [
    "a document of another organization",
    scene(
      document({
        documentManifest: linkSet([FIRST], "d1", { organizationId: "x" }),
      }),
    ),
  ],
  [
    "a document at another manifest",
    scene(document({ documentManifest: linkSet([FIRST], "d9") })),
  ],
  [
    "document targets of another document",
    scene(
      document({
        documentKekTargets: documentTargets([FIRST], { documentId: "x" }),
      }),
    ),
  ],
  [
    "document targets of another link set",
    scene(
      document({
        documentKekTargets: documentTargets([FIRST], {
          linkSetManifestHash: hash("d9"),
        }),
      }),
    ),
  ],
  [
    "document targets of another hash",
    scene(
      document({
        documentKekTargets: documentTargets([FIRST], {
          documentKeyTargetHash: hash("d9"),
        }),
      }),
    ),
  ],
  [
    "document targets that miss a linked container",
    scene(document({ documentManifest: linkSet([FIRST, SECOND]) })),
  ],
  [
    "document targets of a container that is not linked",
    scene(document({ documentKekTargets: documentTargets([SECOND]) })),
  ],
  [
    "document targets that repeat a container",
    scene(
      document({
        documentManifest: linkSet([FIRST, SECOND]),
        documentKekTargets: documentTargets([FIRST, FIRST]),
      }),
    ),
  ],
  ["no authorizing paths", scene(document({ authorizingContainerPaths: [] }))],
  [
    "paths the header does not cite",
    scene(document({ authorizingContainerPaths: [[FIRST], [SECOND]] })),
  ],
  [
    "a header that cites more than its paths",
    scene(document(), { dependencyManifestHashes: hashesOf(FIRST, SECOND) }),
  ],
  [
    "a header that cites another path",
    scene(document(), { dependencyManifestHashes: hashesOf(SECOND) }),
  ],
  [
    "a path that starts at a child",
    scene(document({ authorizingContainerPaths: [[CHILD]] }), {
      dependencyManifestHashes: hashesOf(CHILD),
    }),
  ],
  [
    "a path in another organization",
    scene(document({ authorizingContainerPaths: [[FOREIGN_FIRST]] })),
  ],
  [
    "a path to a container that is not linked",
    scene(document({ authorizingContainerPaths: [[FIRST], [SECOND]] }), {
      dependencyManifestHashes: hashesOf(FIRST, SECOND),
    }),
  ],
  [
    "a path to another manifest than the target's",
    scene(
      document({ authorizingContainerPaths: [[verified(FIRST.state, "af")]] }),
      { dependencyManifestHashes: [hash("af")] },
    ),
  ],
  [
    "an empty path",
    scene(document({ authorizingContainerPaths: [[FIRST], []] })),
  ],
  [
    "a container the writer may only read",
    scene(
      document({
        documentManifest: linkSet([READER]),
        documentKekTargets: documentTargets([READER]),
        authorizingContainerPaths: [[READER]],
      }),
      { dependencyManifestHashes: hashesOf(READER) },
    ),
  ],
  [
    "a writer who is not granted",
    scene(document(), { writerUserId: "mallory" }),
  ],
];
