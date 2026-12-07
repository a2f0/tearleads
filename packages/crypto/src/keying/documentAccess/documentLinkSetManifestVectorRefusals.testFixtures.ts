import {
  grant,
  hash,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  CHILD,
  eventOf,
  FIRST,
  FOREIGN,
  hashesOf,
  linkBody,
  linkSet,
  type NamedScene,
  READER,
  SECOND,
  THIRD,
  unlinkBody,
} from "./documentAccessVectors.testFixtures";
import {
  FOREIGN_CHILD,
  ids,
  initial,
  LINKED,
  linking,
  rewrap,
  unlinking,
} from "./documentLinkSetManifestVectorScenes.testFixtures";

/** The scenes of the link-set manifest vectors a verifier refuses. */
export const REFUSED: readonly NamedScene[] = [
  ["a hash that is not the derived state's", initial()],
  ["a body that is null", initial({}, {}, null)],
  [
    "a body of another event",
    initial({}, {}, { ...linkBody(FIRST), eventType: "document.purge" }),
  ],
  ["an event on a container", initial({}, { objectKind: "container" })],
  [
    "a body of another type than its event",
    initial({}, { eventType: "document.unlink" }),
  ],
  [
    "a first link with rewraps",
    initial({}, {}, { ...linkBody(FIRST), blobRewraps: [rewrap(ids(FIRST))] }),
  ],
  [
    "a first link after a manifest",
    initial({}, { previousManifestHash: hash("d1") }),
  ],
  ["an unlink of no manifest", initial({}, {}, unlinkBody(FIRST))],
  [
    "a link after another manifest",
    linking({}, { previousManifestHash: hash("d9") }),
  ],
  [
    "a link of another document",
    linking({ previousManifest: linkSet([FIRST], "d1", { documentId: "x" }) }),
  ],
  [
    "a link in another organization",
    linking({
      previousManifest: linkSet([FIRST], "d1", { organizationId: "x" }),
    }),
  ],
  [
    "a path that starts at a child",
    linking({ authorizingContainerPaths: [[CHILD]] }),
  ],
  [
    "a path that crosses organizations",
    linking({ authorizingContainerPaths: [[FIRST, FOREIGN_CHILD]] }),
  ],
  [
    "a path that is not contiguous",
    linking({ authorizingContainerPaths: [[FIRST, SECOND]] }),
  ],
  [
    "a target path that starts at a child",
    initial({ targetContainerPath: [CHILD] }, {}, linkBody(CHILD)),
  ],
  [
    "a target in another organization",
    initial(
      { targetContainerPath: [FOREIGN] },
      { dependencyManifestHashes: [FOREIGN.manifestHash] },
      linkBody(FOREIGN),
    ),
  ],
  [
    "a path to a container that is not linked",
    linking({ authorizingContainerPaths: [[FIRST], [THIRD]] }),
  ],
  ["an empty path", linking({ authorizingContainerPaths: [[FIRST], []] })],
  [
    "a citation without a path",
    linking({}, { dependencyManifestHashes: hashesOf(FIRST, SECOND, THIRD) }),
  ],
  [
    "a cited target without its path",
    initial({ targetContainerPath: undefined }),
  ],
  [
    "no target path",
    initial(
      { targetContainerPath: undefined },
      { dependencyManifestHashes: [] },
    ),
  ],
  [
    "an empty target path",
    initial({ targetContainerPath: [] }, { dependencyManifestHashes: [] }),
  ],
  [
    "a target path to another container",
    initial(
      { targetContainerPath: [SECOND] },
      { dependencyManifestHashes: [SECOND.manifestHash] },
    ),
  ],
  [
    "a target path to another manifest",
    initial({}, {}, { ...linkBody(FIRST), containerManifestHash: hash("ff") }),
  ],
  ["a target that is not cited", initial({}, { dependencyManifestHashes: [] })],
  [
    "a target the signer may only read",
    initial(
      { targetContainerPath: [READER] },
      { dependencyManifestHashes: [READER.manifestHash] },
      linkBody(READER),
    ),
  ],
  ["a signer who is not granted", initial({}, { signerUserId: "mallory" })],
  [
    "a link to a linked container",
    linking(
      { targetContainerPath: [FIRST] },
      { dependencyManifestHashes: [FIRST.manifestHash] },
      linkBody(FIRST),
    ),
  ],
  [
    "a link without existing access",
    linking({ authorizingContainerPaths: undefined }),
  ],
  ["a link with no paths", linking({ authorizingContainerPaths: [] })],
  [
    "a link whose existing path is not cited",
    linking({}, { dependencyManifestHashes: [SECOND.manifestHash] }),
  ],
  [
    "a link through a container the signer may only read",
    linking(
      {
        previousManifest: linkSet([READER]),
        authorizingContainerPaths: [[READER]],
      },
      { dependencyManifestHashes: hashesOf(READER, SECOND) },
    ),
  ],
  [
    "a link to a target the signer may only read",
    linking(
      { targetContainerPath: [READER] },
      { dependencyManifestHashes: hashesOf(FIRST, READER) },
      linkBody(READER),
    ),
  ],
  [
    "an unlink of a container that is not linked",
    unlinking(
      { targetContainerPath: [THIRD] },
      { dependencyManifestHashes: hashesOf(FIRST, THIRD) },
      unlinkBody(THIRD),
    ),
  ],
  [
    "an unlink of the last container",
    unlinking(
      {
        previousManifest: LINKED,
        authorizingContainerPaths: [],
        targetContainerPath: [FIRST],
      },
      {
        previousManifestHash: LINKED.manifestHash,
        dependencyManifestHashes: [FIRST.manifestHash],
      },
      unlinkBody(FIRST),
    ),
  ],
  [
    "an unlink of a target the signer may only read",
    unlinking(
      {
        previousManifest: linkSet([FIRST, READER], "d2", { epoch: 2 }),
        targetContainerPath: [READER],
      },
      { dependencyManifestHashes: hashesOf(FIRST, READER) },
      unlinkBody(READER),
    ),
  ],
  [
    "an unlink with no remaining access",
    unlinking({ authorizingContainerPaths: [] }),
  ],
  [
    "an unlink whose remaining path is not cited",
    unlinking({}, { dependencyManifestHashes: [SECOND.manifestHash] }),
  ],
  [
    "an unlink authorized through its own target",
    unlinking({ authorizingContainerPaths: [[SECOND]] }),
  ],
  [
    "a link after an epoch that is no number",
    linking({ previousManifest: linkSet([FIRST], "d1", { epoch: "x" }) }),
  ],
  [
    "a link after an epoch that is a fraction",
    linking({ previousManifest: linkSet([FIRST], "d1", { epoch: 0.5 }) }),
  ],
  [
    "a link after an epoch that is null",
    linking({ previousManifest: linkSet([FIRST], "d1", { epoch: null }) }),
  ],
  [
    "a link after a link set with a repeated container",
    linking({
      previousManifest: verified(
        {
          ...LINKED.state,
          linkedContainerIds: [...ids(FIRST), ...ids(FIRST)],
        },
        "d1",
      ),
    }),
  ],
  [
    "a link after a link set with a container that is no string",
    linking({
      previousManifest: verified(
        { ...LINKED.state, linkedContainerIds: [...ids(FIRST), 1] },
        "d1",
      ),
    }),
  ],
  [
    "a link after a manifest hash that is no hash",
    linking(
      { previousManifest: { ...LINKED, manifestHash: "nope" } },
      { previousManifestHash: "nope" },
    ),
  ],
  [
    "an event hash that is no hash",
    {
      ...initial(),
      event: {
        ...eventOf(linkBody(FIRST), {
          dependencyManifestHashes: [FIRST.manifestHash],
        }),
        eventHash: "nope",
      },
    },
  ],
  ["a document without an id", initial({}, { objectId: "" })],
  ["a document id with a lone surrogate", initial({}, { objectId: "d\ud800" })],
  [
    "rewraps of another document",
    linking(
      {},
      {},
      {
        ...linkBody(SECOND),
        blobRewraps: [rewrap(ids(FIRST, SECOND), { documentId: "x" })],
      },
    ),
  ],
  [
    "rewraps for a container that is not linked",
    linking(
      {},
      {},
      {
        ...linkBody(SECOND),
        blobRewraps: [rewrap(ids(FIRST, THIRD))],
      },
    ),
  ],
  [
    "rewraps that miss a linked container",
    linking(
      {},
      {},
      {
        ...linkBody(SECOND),
        blobRewraps: [rewrap(ids(FIRST))],
      },
    ),
  ],
  [
    "rewraps without targets",
    linking({}, {}, { ...linkBody(SECOND), blobRewraps: [rewrap([])] }),
  ],
  [
    "rewraps of two bindings, one of which misses a container",
    linking(
      {},
      {},
      {
        ...linkBody(SECOND),
        blobRewraps: [
          {
            ...rewrap([]),
            targets: [
              ...rewrap(ids(FIRST, SECOND)).targets,
              ...rewrap(ids(FIRST), { bindingId: "binding-2" }).targets,
            ],
          },
        ],
      },
    ),
  ],
  [
    "a good rewrap and one without targets",
    linking(
      {},
      {},
      {
        ...linkBody(SECOND),
        blobRewraps: [
          rewrap(ids(FIRST, SECOND)),
          { ...rewrap([]), blobId: "blob-2" },
        ],
      },
    ),
  ],
  [
    "an unlink whose rewraps still name its target",
    unlinking(
      {},
      {},
      {
        ...unlinkBody(SECOND),
        blobRewraps: [rewrap(ids(FIRST, SECOND))],
      },
    ),
  ],
  [
    "a root with grants that reach no one",
    initial(
      {
        targetContainerPath: [
          verified(
            { ...FIRST.state, directGrants: [grant("user", "bob")] },
            "a1",
          ),
        ],
      },
      {},
      linkBody(FIRST),
    ),
  ],
];
