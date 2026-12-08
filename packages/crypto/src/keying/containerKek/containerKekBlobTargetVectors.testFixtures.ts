import { hash } from "../containerAccess/containerAccessVectors.testFixtures";
import {
  A,
  A_KEK,
  B,
  B_KEK,
  containerOf,
  DOCUMENT,
  type Document,
  documentOf,
  kekOf,
} from "./containerKekTargetVectors.testFixtures";
import {
  type NamedScene,
  ROOT_EPOCH_1,
  type Scene,
} from "./containerKekVectors.testFixtures";

/*
 * The scenes the blob content-key target vectors are set in: a blob bound
 * to documents that are linked to containers. Nothing here is signed.
 */

export const BLOB = "blob-1";

/** A verified attachment binding of the blob to `document`. */
const bindingOf = (
  bindingId: unknown,
  document: Document,
  fields: Scene = {},
  body: Scene = {},
  event: Scene = {},
) => {
  const projection = {
    bindingId,
    blobId: BLOB as unknown,
    documentId: document.state.documentId,
    slotId: "slot-1" as unknown,
    documentManifestHash: document.manifestHash,
    ...fields,
  };
  return {
    ...projection,
    body: { ...projection, ...body },
    event: {
      event: {
        objectKind: "blob" as unknown,
        eventType: "attachment.bind" as unknown,
        objectId: projection.blobId,
        organizationId: document.state.organizationId,
        dependencyManifestHashes: [document.manifestHash] as unknown,
        ...event,
      },
    },
  };
};

const DOCUMENT_2 = documentOf("document-2", ["container-a"], "d2");
const ELSEWHERE = containerOf("container-c", "c5", ROOT_EPOCH_1, {
  organizationId: "organization-2",
});
const DOCUMENT_ELSEWHERE = documentOf("document-3", ["container-c"], "d3", {
  organizationId: "organization-2",
});
const BINDING = bindingOf("binding-1", DOCUMENT);

export const blobScene: Scene = {
  blobId: BLOB,
  activeBindings: [BINDING],
  documentManifests: [DOCUMENT],
  linkedContainerManifests: [A, B],
  containerKekStates: [A_KEK, B_KEK],
};

const bound = (binding: Scene, scene: Scene = {}): Scene => ({
  ...blobScene,
  activeBindings: [binding],
  ...scene,
});

const BODY_FIELDS = [
  "bindingId",
  "blobId",
  "documentId",
  "slotId",
  "documentManifestHash",
] as const;

const NOWHERE = documentOf("document-1", ["container-a"], "d1", {
  organizationId: "",
});
const UNHASHED_DOCUMENT = { ...DOCUMENT, manifestHash: "nope" };

export const BLOB_SCENES: readonly NamedScene[] = [
  ["a blob bound to one document", blobScene],
  [
    "a blob bound to two documents that share a container",
    {
      ...blobScene,
      activeBindings: [bindingOf("binding-2", DOCUMENT_2), BINDING],
      documentManifests: [DOCUMENT_2, DOCUMENT],
    },
  ],
  [
    "a blob bound twice to one document",
    {
      ...blobScene,
      activeBindings: [bindingOf("binding-2", DOCUMENT), BINDING],
    },
  ],
  [
    "a blob bound to a document linked to nothing",
    bound(bindingOf("binding-1", documentOf("document-1", [])), {
      documentManifests: [documentOf("document-1", [])],
    }),
  ],
  [
    "bindings whose ids order by code unit",
    {
      ...blobScene,
      activeBindings: [
        bindingOf("\uffff", DOCUMENT),
        bindingOf("\u{1f600}", DOCUMENT),
      ],
    },
  ],
  ["a blob with no binding", { ...blobScene, activeBindings: [] }],
  [
    "a binding of another blob",
    bound(bindingOf("binding-1", DOCUMENT, { blobId: "blob-2" })),
  ],
  [
    "a binding of another blob after one whose body differs",
    {
      ...blobScene,
      activeBindings: [
        bindingOf("binding-2", DOCUMENT, { blobId: "blob-2" }),
        bindingOf("binding-1", DOCUMENT, {}, { slotId: "slot-2" }),
      ],
    },
  ],
  ...BODY_FIELDS.map(
    (field): NamedScene => [
      `a binding whose body has another ${field}`,
      bound(bindingOf("binding-1", DOCUMENT, {}, { [field]: "other" })),
    ],
  ),
  [
    "a binding whose event is of a document",
    bound(bindingOf("binding-1", DOCUMENT, {}, {}, { objectKind: "document" })),
  ],
  [
    "a binding whose event is a detach",
    bound(
      bindingOf(
        "binding-1",
        DOCUMENT,
        {},
        {},
        { eventType: "attachment.detach" },
      ),
    ),
  ],
  [
    "a binding whose event is of another blob",
    bound(bindingOf("binding-1", DOCUMENT, {}, {}, { objectId: "blob-2" })),
  ],
  ["a binding twice", { ...blobScene, activeBindings: [BINDING, BINDING] }],
  [
    "a binding twice and a document manifest twice",
    {
      ...blobScene,
      activeBindings: [BINDING, BINDING],
      documentManifests: [DOCUMENT, DOCUMENT],
    },
  ],
  [
    "a document manifest twice",
    { ...blobScene, documentManifests: [DOCUMENT, DOCUMENT] },
  ],
  [
    "a binding without its document manifest",
    { ...blobScene, documentManifests: [DOCUMENT_2] },
  ],
  [
    "a document of another organization than its binding's event",
    bound(
      bindingOf(
        "binding-1",
        DOCUMENT,
        {},
        {},
        { organizationId: "organization-2" },
      ),
    ),
  ],
  [
    "a binding whose event does not cite its document manifest",
    bound(
      bindingOf(
        "binding-1",
        DOCUMENT,
        {},
        {},
        { dependencyManifestHashes: [hash("ee")] },
      ),
    ),
  ],
  [
    "a binding whose event cites nothing",
    bound(
      bindingOf(
        "binding-1",
        DOCUMENT,
        {},
        {},
        { dependencyManifestHashes: [] },
      ),
    ),
  ],
  [
    "a binding that cites another manifest of its document than the one handed",
    bound(
      bindingOf(
        "binding-1",
        DOCUMENT,
        { documentManifestHash: hash("ee") },
        {},
        {
          dependencyManifestHashes: [hash("ee")],
        },
      ),
    ),
  ],
  [
    "a document linked to a container without a manifest",
    { ...blobScene, linkedContainerManifests: [A] },
  ],
  [
    "a container manifest twice",
    { ...blobScene, linkedContainerManifests: [A, B, A] },
  ],
  [
    "a container manifest twice and a binding without its document manifest",
    {
      ...blobScene,
      linkedContainerManifests: [A, B, A],
      documentManifests: [],
    },
  ],
  [
    "a stale key state",
    {
      ...blobScene,
      containerKekStates: [kekOf(A, { accessManifestHash: hash("ee") }), B_KEK],
    },
  ],
  [
    "a key state at epoch zero",
    {
      ...blobScene,
      containerKekStates: [kekOf(A, { containerKeyEpoch: 0 }), B_KEK],
    },
  ],
  [
    "a second binding whose document is refused",
    {
      ...blobScene,
      activeBindings: [BINDING, bindingOf("binding-2", DOCUMENT_ELSEWHERE)],
      documentManifests: [DOCUMENT, DOCUMENT_ELSEWHERE],
    },
  ],
  [
    "documents of two organizations",
    {
      ...blobScene,
      activeBindings: [BINDING, bindingOf("binding-2", DOCUMENT_ELSEWHERE)],
      documentManifests: [DOCUMENT, DOCUMENT_ELSEWHERE],
      linkedContainerManifests: [A, B, ELSEWHERE],
      containerKekStates: [A_KEK, B_KEK, kekOf(ELSEWHERE)],
    },
  ],
  [
    "a document without an organization",
    bound(bindingOf("binding-1", NOWHERE), {
      documentManifests: [NOWHERE],
      linkedContainerManifests: [
        containerOf("container-a", "a1", ROOT_EPOCH_1, { organizationId: "" }),
      ],
      containerKekStates: [A_KEK],
    }),
  ],
  [
    "two bindings whose target keys join to one text",
    {
      ...blobScene,
      activeBindings: [
        bindingOf("a", documentOf("b:c", ["container-a"], "d4")),
        bindingOf("a:b", documentOf("c", ["container-a"], "d5")),
      ],
      documentManifests: [
        documentOf("b:c", ["container-a"], "d4"),
        documentOf("c", ["container-a"], "d5"),
      ],
    },
  ],
  [
    "a blob without an id",
    bound(bindingOf("binding-1", DOCUMENT, { blobId: "" }), { blobId: "" }),
  ],
  ["a binding without an id", bound(bindingOf("", DOCUMENT))],
  [
    "a binding without an id of a document linked to nothing",
    bound(bindingOf("", documentOf("document-1", [])), {
      documentManifests: [documentOf("document-1", [])],
    }),
  ],
  [
    "a document without an id",
    bound(bindingOf("binding-1", documentOf("", ["container-a"])), {
      documentManifests: [documentOf("", ["container-a"])],
    }),
  ],
  [
    "a document whose manifest hash is no hash",
    bound(bindingOf("binding-1", UNHASHED_DOCUMENT), {
      documentManifests: [UNHASHED_DOCUMENT],
    }),
  ],
  [
    "a blob whose id is not well-formed",
    bound(bindingOf("binding-1", DOCUMENT, { blobId: "b\ud800" }), {
      blobId: "b\ud800",
    }),
  ],
  [
    "a binding whose id is not well-formed",
    bound(bindingOf("b\ud800", DOCUMENT)),
  ],
  [
    "a binding whose id is not well-formed of a document linked to nothing",
    bound(bindingOf("b\ud800", documentOf("document-1", [])), {
      documentManifests: [documentOf("document-1", [])],
    }),
  ],
];
