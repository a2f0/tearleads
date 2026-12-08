import {
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  type NamedScene,
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
  type Scene,
} from "./containerKekVectors.testFixtures";

/*
 * The scenes the document content-key target vectors are set in: a document
 * linked to containers. Nothing here is signed: a verified value is handed
 * to a derivation as a plain object of the fields it reads.
 */

/** A verified manifest of a container at a key epoch. */
export const containerOf = (
  containerId: unknown,
  byte: string,
  containerKeyEpochId: unknown = ROOT_EPOCH_1,
  state: Scene = {},
) => ({
  manifestHash: hash(byte) as unknown,
  state: {
    containerId,
    organizationId: ORGANIZATION as unknown,
    containerKeyEpochId,
    ...state,
  },
});
type Container = ReturnType<typeof containerOf>;

/** The verified key state of a container at `manifest`. */
export const kekOf = (manifest: Container, fields: Scene = {}) => ({
  containerId: manifest.state.containerId,
  accessManifestHash: manifest.manifestHash,
  containerKeyEpochId: manifest.state.containerKeyEpochId,
  containerKeyEpoch: 1 as unknown,
  ...fields,
});

/** A verified link-set manifest of a document. */
export const documentOf = (
  documentId: unknown,
  linkedContainerIds: unknown,
  byte = "d1",
  state: Scene = {},
) => ({
  manifestHash: hash(byte) as unknown,
  state: {
    documentId,
    organizationId: ORGANIZATION as unknown,
    linkedContainerIds,
    ...state,
  },
});
export type Document = ReturnType<typeof documentOf>;

export const A = containerOf("container-a", "a1");
export const B = containerOf("container-b", "b1", ROOT_EPOCH_2);
export const A_KEK = kekOf(A);
export const B_KEK = kekOf(B, { containerKeyEpoch: 2 });
export const DOCUMENT = documentOf("document-1", [
  "container-b",
  "container-a",
]);

export const documentScene: Scene = {
  documentManifest: DOCUMENT,
  linkedContainerManifests: [A, B],
  containerKekStates: [B_KEK, A_KEK],
};

const one = (container: Container, kek: Scene, document = "container-a") => ({
  documentManifest: documentOf("document-1", [document]),
  linkedContainerManifests: [container],
  containerKekStates: [kek],
});

const ASTRAL = containerOf("\u{1f600}", "c1");
const PRIVATE = containerOf("\uffff", "c2");
const SURROGATE = containerOf("a\ud800", "c3");
const UNNAMED = containerOf("", "c4");
const UNHASHED = { ...A, manifestHash: "nope" };
const UNKEYED = containerOf("container-a", "a1", "");

export const DOCUMENT_SCENES: readonly NamedScene[] = [
  ["a document linked to two containers", documentScene],
  [
    "a document linked to nothing",
    { ...documentScene, documentManifest: documentOf("document-1", []) },
  ],
  [
    "a document linked to one of the containers it is handed",
    {
      ...documentScene,
      documentManifest: documentOf("document-1", ["container-a"]),
    },
  ],
  [
    "a document linked to nothing and handed nothing",
    {
      documentManifest: documentOf("document-1", []),
      linkedContainerManifests: [],
      containerKekStates: [],
    },
  ],
  [
    "containers whose ids order by code unit",
    {
      documentManifest: documentOf("document-1", ["\uffff", "\u{1f600}"]),
      linkedContainerManifests: [ASTRAL, PRIVATE],
      containerKekStates: [kekOf(ASTRAL), kekOf(PRIVATE)],
    },
  ],
  [
    "a container manifest twice",
    { ...documentScene, linkedContainerManifests: [A, B, A] },
  ],
  [
    "a container key state twice",
    { ...documentScene, containerKekStates: [A_KEK, B_KEK, A_KEK] },
  ],
  [
    "a container manifest twice and a key state twice",
    {
      ...documentScene,
      linkedContainerManifests: [A, A],
      containerKekStates: [A_KEK, A_KEK],
    },
  ],
  [
    "a container manifest twice and a link without a manifest",
    {
      documentManifest: documentOf("document-1", ["container-c"]),
      linkedContainerManifests: [A, A],
      containerKekStates: [A_KEK],
    },
  ],
  [
    "a link without a manifest",
    { ...documentScene, linkedContainerManifests: [A] },
  ],
  [
    "a link without a key state",
    { ...documentScene, containerKekStates: [A_KEK] },
  ],
  [
    "a link that is no text",
    { ...documentScene, documentManifest: documentOf("document-1", [7]) },
  ],
  [
    "a container of another organization",
    one(
      containerOf("container-a", "a1", ROOT_EPOCH_1, {
        organizationId: "organization-2",
      }),
      A_KEK,
    ),
  ],
  [
    "a document of another organization",
    {
      ...documentScene,
      documentManifest: documentOf("document-1", ["container-a"], "d1", {
        organizationId: "organization-2",
      }),
    },
  ],
  [
    "a key state verified at another manifest",
    one(A, kekOf(A, { accessManifestHash: hash("ee") })),
  ],
  [
    "a container of another organization whose key state is stale",
    one(
      containerOf("container-a", "a1", ROOT_EPOCH_1, {
        organizationId: "organization-2",
      }),
      kekOf(A, { accessManifestHash: hash("ee") }),
    ),
  ],
  [
    "a container without a key epoch",
    one(
      containerOf("container-a", "a1", null),
      kekOf(A, { containerKeyEpochId: null }),
    ),
  ],
  [
    "a key state at another key epoch",
    one(A, kekOf(A, { containerKeyEpochId: ROOT_EPOCH_2 })),
  ],
  [
    "a stale key state at another key epoch",
    one(
      A,
      kekOf(A, {
        accessManifestHash: hash("ee"),
        containerKeyEpochId: ROOT_EPOCH_2,
      }),
    ),
  ],
  [
    "a container linked twice",
    {
      ...documentScene,
      documentManifest: documentOf("document-1", [
        "container-a",
        "container-a",
      ]),
    },
  ],
  [
    "a container linked twice after a link without a manifest",
    {
      ...documentScene,
      documentManifest: documentOf("document-1", [
        "container-a",
        "container-a",
        "container-c",
      ]),
    },
  ],
  ["a container without an id", one(UNNAMED, kekOf(UNNAMED), "")],
  [
    "a container whose manifest hash is no hash",
    one(UNHASHED, kekOf(UNHASHED)),
  ],
  [
    "a container whose manifest hash is no text",
    one({ ...A, manifestHash: 7 }, kekOf(A, { accessManifestHash: 7 })),
  ],
  ["a container whose key epoch id is empty", one(UNKEYED, kekOf(UNKEYED))],
  [
    "a container whose key epoch id is no text",
    one(
      containerOf("container-a", "a1", 7),
      kekOf(A, { containerKeyEpochId: 7 }),
    ),
  ],
  ["a key state at epoch zero", one(A, kekOf(A, { containerKeyEpoch: 0 }))],
  [
    "a key state at a fraction of an epoch",
    one(A, kekOf(A, { containerKeyEpoch: 1.5 })),
  ],
  [
    "a key state at an epoch that is text",
    one(A, kekOf(A, { containerKeyEpoch: "1" })),
  ],
  [
    "a key state at a huge epoch",
    one(A, kekOf(A, { containerKeyEpoch: 1e300 })),
  ],
  [
    "a bad target after a link without a manifest",
    {
      documentManifest: documentOf("document-1", [
        "container-a",
        "container-c",
      ]),
      linkedContainerManifests: [A],
      containerKekStates: [kekOf(A, { containerKeyEpoch: 0 })],
    },
  ],
  [
    "a container whose id is not well-formed",
    one(SURROGATE, kekOf(SURROGATE), "a\ud800"),
  ],
  [
    "a document whose id is not well-formed",
    {
      ...documentScene,
      documentManifest: documentOf("d\ud800", ["container-a"]),
    },
  ],
];
