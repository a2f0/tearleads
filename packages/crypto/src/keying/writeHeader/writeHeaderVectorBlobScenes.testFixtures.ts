import {
  hash,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  FIRST,
  FOREIGN,
  hashesOf,
  READER,
  SECOND,
} from "../documentAccess/documentAccessVectors.testFixtures";
import {
  BLOB_HEADER,
  blob,
  blobTargets,
  DOCUMENT_SCENES,
  document,
  type HeaderScene,
  scene,
} from "./writeHeaderVectorScenes.testFixtures";

/**
 * The scenes of the write header vectors that are of a blob's authorization,
 * of both, and of headers no authorization is read for.
 */
const OTHER_SCENES: readonly (readonly [string, HeaderScene])[] = [
  ["a document header with a blob's authorization", scene(blob())],
  [
    "blob targets of another blob",
    scene(
      blob({ blobKekTargets: blobTargets([FIRST], { blobId: "x" }) }),
      BLOB_HEADER,
    ),
  ],
  [
    "blob targets of another organization",
    scene(
      blob({ blobKekTargets: blobTargets([FIRST], { organizationId: "x" }) }),
      BLOB_HEADER,
    ),
  ],
  [
    "blob targets at another manifest",
    scene(
      blob({
        blobKekTargets: blobTargets([FIRST], {
          blobAccessManifestHash: hash("d9"),
        }),
      }),
      BLOB_HEADER,
    ),
  ],
  [
    "blob targets of another hash",
    scene(
      blob({
        blobKekTargets: blobTargets([FIRST], { blobKeyTargetHash: hash("d9") }),
      }),
      BLOB_HEADER,
    ),
  ],
  [
    "blob targets without a binding",
    scene(
      blob({ blobKekTargets: blobTargets([FIRST], { activeBindingIds: [] }) }),
      BLOB_HEADER,
    ),
  ],
  [
    "blob targets without a target",
    scene(blob({ blobKekTargets: blobTargets([]) }), BLOB_HEADER),
  ],
  [
    "a blob header that cites another path",
    scene(blob(), {
      ...BLOB_HEADER,
      dependencyManifestHashes: hashesOf(SECOND),
    }),
  ],
  [
    "a blob path to a container that is no target",
    scene(blob({ authorizingContainerPaths: [[FIRST], [SECOND]] }), {
      ...BLOB_HEADER,
      dependencyManifestHashes: hashesOf(FIRST, SECOND),
    }),
  ],
  [
    "a blob path in another organization",
    scene(
      blob({
        authorizingContainerPaths: [[FOREIGN]],
        blobKekTargets: blobTargets([FOREIGN]),
      }),
      { ...BLOB_HEADER, dependencyManifestHashes: hashesOf(FOREIGN) },
    ),
  ],
  [
    "a blob path to one target's container at another target's manifest",
    scene(
      blob({
        blobKekTargets: blobTargets([FIRST, SECOND]),
        authorizingContainerPaths: [
          [verified(FIRST.state, SECOND.manifestHash.slice(0, 2))],
        ],
      }),
      { ...BLOB_HEADER, dependencyManifestHashes: hashesOf(SECOND) },
    ),
  ],
  [
    "a blob the writer may only read",
    scene(
      blob({
        authorizingContainerPaths: [[READER]],
        blobKekTargets: blobTargets([READER]),
      }),
      { ...BLOB_HEADER, dependencyManifestHashes: hashesOf(READER) },
    ),
  ],
  [
    "both authorizations for a document header",
    scene({ ...document(), ...blob() }),
  ],
  [
    "both authorizations for a blob header",
    scene({ ...document(), ...blob() }, BLOB_HEADER),
  ],
  ["a header with a short signature", scene({}, { signature: "c2ln" })],
  [
    "a header with a short signature that is not checked",
    scene({}, { signature: "c2ln" }, false),
  ],
  [
    "an unauthorized header whose signature does not verify",
    scene(document(), { writerUserId: "mallory" }, false),
  ],
  ["a header of another version", scene({}, { version: 2 })],
  [
    "a header with citations out of order",
    scene({}, { dependencyManifestHashes: [hash("b2"), hash("b1")] }),
  ],
  [
    "a header with a repeated citation",
    scene({}, { dependencyManifestHashes: [hash("b1"), hash("b1")] }),
  ],
  [
    "a header with a citation that is no hash",
    scene({}, { dependencyManifestHashes: ["x"] }),
  ],
  [
    "a header with citations that are no list",
    scene({}, { dependencyManifestHashes: "x" }),
  ],
  [
    "a header of another kind and with bad citations",
    scene({}, { objectKind: "folder", dependencyManifestHashes: 1 }),
  ],
  ["a header with an extra key", scene({}, { extra: 1 })],
  ["a header without a signature", scene({}, { signature: undefined })],
  [
    "a header with an id with a lone surrogate",
    scene({}, { objectId: "d\ud800" }),
  ],
  [
    "a header with a device name of 129",
    scene({}, { writerDeviceId: "d".repeat(129) }),
  ],
  ["a header of another suite", scene({}, { encryptionSuite: "aes" })],
  [
    "a header with a record id in upper case",
    scene({}, { contentRecordId: "11111111-1111-4111-8111-11111111111A" }),
  ],
  [
    "a header signed before 1970",
    scene({}, { signedAt: "1969-12-31T23:59:59.999Z" }),
  ],
];

export const SCENES = [...DOCUMENT_SCENES, ...OTHER_SCENES];
