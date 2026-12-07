import { hash } from "../containerAccess/containerAccessVectors.testFixtures";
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
} from "./documentAccessVectors.testFixtures";

/*
 * The scenes of the attachment event vectors: a signed event of a body, and
 * what its verifier is handed beside it.
 */

export const BIND = "verifyAttachmentBindingEvent";
export const DETACH = "verifyAttachmentDetachEvent";

export const LINKED = linkSet([FIRST]);

const bindBody = (fields: Scene = {}): Scene => ({
  eventType: "attachment.bind",
  bindingId: "binding-1",
  blobId: "blob-1",
  documentId: DOCUMENT,
  slotId: "slot-1",
  expectedBindingId: null,
  documentManifestHash: LINKED.manifestHash,
  ...fields,
});

const detachBody = (fields: Scene = {}): Scene => {
  const { expectedBindingId: _, ...body } = bindBody();
  return { ...body, eventType: "attachment.detach", ...fields };
};

/** A scene: a signed event of `body`, and what its verifier is handed. */
export interface AttachmentScene {
  readonly body: unknown;
  readonly event: Scene;
  readonly rest: Scene;
  readonly signatures: boolean;
}

function scene(
  body: unknown,
  rest: Scene = {},
  eventFields: Scene = {},
  signatures = true,
): AttachmentScene {
  return {
    body,
    event: eventFields,
    rest: {
      documentManifest: LINKED,
      authorizingContainerPaths: [[FIRST]],
      ...rest,
    },
    signatures,
  };
}

export const SCENES: readonly (readonly [string, string, AttachmentScene])[] = [
  [BIND, "a bind", scene(bindBody())],
  [DETACH, "a detach", scene(detachBody())],
  [
    BIND,
    "a bind whose signature does not verify",
    scene(bindBody(), {}, {}, false),
  ],
  [
    DETACH,
    "a detach whose signature does not verify",
    scene(detachBody(), {}, {}, false),
  ],
  [
    BIND,
    "a bind of a binding",
    scene(bindBody({ expectedBindingId: "binding-0" }), {
      expectedPreviousBindingId: "binding-0",
    }),
  ],
  [
    BIND,
    "a bind held to everything it says",
    scene(bindBody(), {
      expectedBindingId: "binding-1",
      expectedBlobId: "blob-1",
      expectedDocumentId: DOCUMENT,
      expectedDocumentManifestHash: LINKED.manifestHash,
      expectedPreviousBindingId: null,
    }),
  ],
  [
    DETACH,
    "a detach held to everything it says",
    scene(detachBody(), {
      expectedBindingId: "binding-1",
      expectedBlobId: "blob-1",
      expectedDocumentId: DOCUMENT,
      expectedDocumentManifestHash: LINKED.manifestHash,
    }),
  ],
  [
    BIND,
    "a bind through a child's parent",
    scene(
      bindBody({ documentManifestHash: hash("d3") }),
      {
        documentManifest: linkSet([CHILD], "d3"),
        authorizingContainerPaths: [[FIRST, CHILD]],
      },
      {
        dependencyManifestHashes: [
          hash("d3"),
          ...hashesOf(FIRST, CHILD),
        ].sort(),
      },
    ),
  ],
  [
    BIND,
    "a bind through a group",
    scene(
      bindBody({ documentManifestHash: hash("d4") }),
      {
        documentManifest: linkSet([GROUPED], "d4"),
        authorizingContainerPaths: [[GROUPED]],
        principalPolicies: [MEMBER_POLICY],
      },
      { dependencyManifestHashes: [hash("d4"), GROUPED.manifestHash].sort() },
    ),
  ],
  [
    BIND,
    "a bind through a group the signer left",
    scene(
      bindBody({ documentManifestHash: hash("d4") }),
      {
        documentManifest: linkSet([GROUPED], "d4"),
        authorizingContainerPaths: [[GROUPED]],
        principalPolicies: [FORMER_MEMBER_POLICY],
      },
      { dependencyManifestHashes: [hash("d4"), GROUPED.manifestHash].sort() },
    ),
  ],
  [
    DETACH,
    "a detach through a group as it was cited",
    scene(
      detachBody({ documentManifestHash: hash("d4") }),
      {
        documentManifest: linkSet([GROUPED], "d4"),
        authorizingContainerPaths: [[GROUPED]],
        principalPolicies: [FORMER_MEMBER_POLICY],
        authorizationMembership: "referenced",
      },
      { dependencyManifestHashes: [hash("d4"), GROUPED.manifestHash].sort() },
    ),
  ],
  [BIND, "a body that is null", scene(null)],
  [
    BIND,
    "a body of a link",
    scene({ ...bindBody(), eventType: "document.link" }),
  ],
  [
    BIND,
    "a body with a bad hash",
    scene(bindBody({ documentManifestHash: "x" })),
  ],
  [DETACH, "a body with an extra key", scene(detachBody({ extra: 1 }))],
  [
    BIND,
    "a body with a lone surrogate",
    scene(bindBody({ slotId: "s\ud800" })),
  ],
  [
    BIND,
    "a bad body and a bad event",
    scene(bindBody({ slotId: 1 }), {}, { version: 2 }),
  ],
  [BIND, "an event of another version", scene(bindBody(), {}, { version: 2 })],
  [
    BIND,
    "an event of another body",
    scene(bindBody(), {}, { bodyHash: hash("00") }),
  ],
  [
    BIND,
    "an event of another signer",
    scene(bindBody(), {}, { signerKeyFingerprint: hash("00") }),
  ],
  [
    BIND,
    "an event with a short signature",
    scene(bindBody(), {}, { signature: "c2ln" }),
  ],
  [
    BIND,
    "an event with a short signature that is not checked",
    scene(bindBody(), {}, { signature: "c2ln" }, false),
  ],
  [BIND, "no event", scene(bindBody(), {}, { replace: undefined })],
  [
    BIND,
    "an event on a document",
    scene(
      bindBody(),
      {},
      { eventType: "document.link", objectKind: "document" },
    ),
  ],
  [
    BIND,
    "an event on a document whose signature does not verify",
    scene(
      bindBody(),
      {},
      { eventType: "document.link", objectKind: "document" },
      false,
    ),
  ],
  [
    BIND,
    "an event on another blob",
    scene(bindBody(), {}, { objectId: "blob-2" }),
  ],
  [
    BIND,
    "a bind body in a detach event",
    scene(bindBody(), {}, { eventType: "attachment.detach" }),
  ],
  [
    BIND,
    "an event that does not cite the document",
    scene(bindBody(), {}, { dependencyManifestHashes: [FIRST.manifestHash] }),
  ],
  [
    BIND,
    "a detach handed to the bind verifier",
    scene(detachBody(), {}, { eventType: "attachment.detach" }),
  ],
  [
    DETACH,
    "a bind handed to the detach verifier",
    scene(bindBody(), {}, { eventType: "attachment.bind" }),
  ],
  [
    BIND,
    "another binding than expected",
    scene(bindBody(), { expectedBindingId: "binding-2" }),
  ],
  [
    DETACH,
    "another binding than expected, and another blob",
    scene(detachBody(), {
      expectedBindingId: "binding-2",
      expectedBlobId: "blob-2",
    }),
  ],
  [
    BIND,
    "another blob than expected",
    scene(bindBody(), { expectedBlobId: "blob-2" }),
  ],
  [
    DETACH,
    "another document than expected",
    scene(detachBody(), { expectedDocumentId: "document-2" }),
  ],
  [
    BIND,
    "another manifest than expected",
    scene(bindBody(), { expectedDocumentManifestHash: hash("d9") }),
  ],
  [
    BIND,
    "an expected binding that is null",
    scene(bindBody(), { expectedBindingId: null }),
  ],
  [
    BIND,
    "a first binding where one is expected",
    scene(bindBody(), { expectedPreviousBindingId: "binding-0" }),
  ],
  [
    BIND,
    "a binding of a binding where none is expected",
    scene(bindBody({ expectedBindingId: "binding-0" }), {
      expectedPreviousBindingId: null,
    }),
  ],
  [
    DETACH,
    "a detach with an expected previous binding",
    scene(detachBody(), { expectedPreviousBindingId: "binding-0" }),
  ],
  [
    BIND,
    "a body of another document",
    scene(bindBody({ documentId: "document-2" })),
  ],
  [
    BIND,
    "a body of another manifest",
    scene(
      bindBody({ documentManifestHash: hash("d9") }),
      {},
      { dependencyManifestHashes: [hash("d9"), FIRST.manifestHash].sort() },
    ),
  ],
  [
    DETACH,
    "a document of another organization",
    scene(detachBody(), {
      documentManifest: linkSet([FIRST], "d1", {
        organizationId: "organization-2",
      }),
    }),
  ],
  [
    BIND,
    "a path that starts at a child",
    scene(bindBody(), { authorizingContainerPaths: [[CHILD]] }),
  ],
  [
    DETACH,
    "a path to a container that is not linked",
    scene(detachBody(), { authorizingContainerPaths: [[FIRST], [SECOND]] }),
  ],
  [
    BIND,
    "an empty path",
    scene(bindBody(), { authorizingContainerPaths: [[]] }),
  ],
  [
    BIND,
    "a citation without a path",
    scene(
      bindBody(),
      {},
      {
        dependencyManifestHashes: [
          LINKED.manifestHash,
          ...hashesOf(FIRST, SECOND),
        ].sort(),
      },
    ),
  ],
  [
    BIND,
    "no paths",
    scene(
      bindBody(),
      { authorizingContainerPaths: undefined },
      { dependencyManifestHashes: [LINKED.manifestHash] },
    ),
  ],
  [
    DETACH,
    "no paths and a cited container",
    scene(detachBody(), { authorizingContainerPaths: undefined }),
  ],
  [
    BIND,
    "a path that is not cited",
    scene(bindBody(), {}, { dependencyManifestHashes: [LINKED.manifestHash] }),
  ],
  [
    BIND,
    "a container the signer may only read",
    scene(
      bindBody({ documentManifestHash: hash("d5") }),
      {
        documentManifest: linkSet([READER], "d5"),
        authorizingContainerPaths: [[READER]],
      },
      { dependencyManifestHashes: [hash("d5"), READER.manifestHash].sort() },
    ),
  ],
  [
    DETACH,
    "a signer who is not granted",
    scene(detachBody(), {}, { signerUserId: "mallory" }),
  ],
];
