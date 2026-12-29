import { expect, test } from "bun:test";
import { deriveBuiltInSystemContainers } from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import { createCanonicalSelfContactIdentity } from "./canonicalSelfContact.testUtils";
import {
  createExplorerContainerRulesContext,
  type ExplorerContainerRulesContext,
} from "./containerRules";
import {
  createExplorerTargetLookups,
  getDocumentLinkTargetOptions,
  getDocumentMoveTargetOptions,
  getMoveTargetOptions,
} from "./targetOptions";

const CONTACTS_SLOT = "contacts-slot";
const TRASH_SLOT = "trash-slot";
const CONTACTS_CONTAINER_ID = "contacts-container";
const TRASH_CONTAINER_ID = "trash-container";
const selfContactIdentity = await createCanonicalSelfContactIdentity("abc");

const rulesContext = createExplorerContainerRulesContext({
  contactsContainerId: CONTACTS_CONTAINER_ID,
  contactsSystemSlot: CONTACTS_SLOT,
  currentOrganizationId: "org-1",
  selfContactIdentity,
  trashSystemSlot: TRASH_SLOT,
});

function containerNode(
  overrides: Partial<ContainerNode> & Pick<ContainerNode, "id">,
): ContainerNode {
  return {
    effectiveAccessLevel: "admin",
    kind: "container",
    name: overrides.name ?? overrides.id,
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

const nodes: ReadonlyArray<ContainerNode> = [
  containerNode({ id: "root-container", name: "/", parentId: null }),
  containerNode({ id: CONTACTS_CONTAINER_ID, systemSlot: CONTACTS_SLOT }),
  containerNode({ id: TRASH_CONTAINER_ID, systemSlot: TRASH_SLOT }),
  containerNode({ id: "user-container", icon: "folder", name: "Documents" }),
];

function documentSummary(
  overrides: Partial<DocumentSummary> & Pick<DocumentSummary, "id">,
): DocumentSummary {
  return {
    containerId: "user-container",
    documentId: "document-1",
    title: "Document",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

const NO_LINKS: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

function moveTargets(
  testNodes: ReadonlyArray<ContainerNode>,
  documents: ReadonlyArray<DocumentSummary>,
  documentLocalId: string,
  context: ExplorerContainerRulesContext = rulesContext,
  linkedContainerIdsByDocumentId: ReadonlyMap<
    string,
    ReadonlyArray<string>
  > = NO_LINKS,
) {
  return getDocumentMoveTargetOptions(
    testNodes,
    documentLocalId,
    createExplorerTargetLookups(testNodes, documents),
    context,
    linkedContainerIdsByDocumentId,
  );
}

function linkTargets(
  testNodes: ReadonlyArray<ContainerNode>,
  documents: ReadonlyArray<DocumentSummary>,
  documentLocalId: string,
  linkedContainerIds: ReadonlyArray<string>,
  context: ExplorerContainerRulesContext = rulesContext,
) {
  return getDocumentLinkTargetOptions(
    testNodes,
    documentLocalId,
    linkedContainerIds,
    createExplorerTargetLookups(testNodes, documents),
    context,
  );
}

test("a document in trash can be moved out to another container", () => {
  const trashedDocument = documentSummary({
    id: "trashed-doc",
    containerId: TRASH_CONTAINER_ID,
    documentKind: "note",
  });
  const options = moveTargets(nodes, [trashedDocument], trashedDocument.id);
  const optionIds = options.map((option) => option.id);

  // The trash container itself is excluded (can't move to current container),
  // and the Contacts system container rejects non-contact documents.
  expect(optionIds).not.toContain(TRASH_CONTAINER_ID);
  expect(optionIds).not.toContain(CONTACTS_CONTAINER_ID);
  expect(optionIds).toContain("user-container");
  expect(optionIds).toContain("root-container");
});

test("a linked null-container document cannot be moved from recovery", () => {
  const linkedDocument = documentSummary({
    id: "linked-document",
    containerId: null,
  });
  const options = moveTargets(
    nodes,
    [linkedDocument],
    linkedDocument.id,
    rulesContext,
    new Map([["document-1", ["foreign-container"]]]),
  );

  expect(options).toEqual([]);
});

test("an unlinked null-container document can be moved from recovery", () => {
  const orphanedDocument = documentSummary({
    id: "orphaned-document",
    containerId: null,
  });
  const options = moveTargets(
    nodes,
    [orphanedDocument],
    orphanedDocument.id,
    createExplorerContainerRulesContext({
      contactsContainerId: CONTACTS_CONTAINER_ID,
      contactsSystemSlot: CONTACTS_SLOT,
      currentOrganizationId: "org-1",
      selfContactIdentity,
      trashSystemSlot: TRASH_SLOT,
    }),
    new Map([["document-1", []]]),
  );

  expect(options.map(({ id }) => id)).toContain("user-container");
});

test("a document in trash cannot be linked to another container", () => {
  const trashedDocument = documentSummary({
    id: "trashed-doc",
    containerId: TRASH_CONTAINER_ID,
    documentKind: "note",
  });
  const options = linkTargets(nodes, [trashedDocument], trashedDocument.id, [
    TRASH_CONTAINER_ID,
  ]);

  expect(options).toEqual([]);
});

test("the trash container is not offered as a link target", () => {
  // The trash is a move-only system folder: a document reaches it by deletion,
  // never by linking. Linking a document that lives in a plain container must
  // therefore exclude the trash from the destination list, even though that same
  // document CAN be moved to the trash (see the move-target test below).
  const userDocument = documentSummary({
    id: "user-doc",
    containerId: "user-container",
    documentKind: "note",
  });
  const options = linkTargets(nodes, [userDocument], userDocument.id, [
    "user-container",
  ]);
  const optionIds = options.map((option) => option.id);

  expect(optionIds).not.toContain(TRASH_CONTAINER_ID);
  // A plain sibling container is still a valid link target.
  expect(optionIds).toContain("root-container");
});

test("a contact can be linked out of contacts but not into the trash", () => {
  // Mirrors the reported repro: right-clicking a contact and choosing "Link"
  // must not list the trash, while ordinary folders remain available.
  const contactDocument = documentSummary({
    id: "contact-doc",
    containerId: CONTACTS_CONTAINER_ID,
    documentKind: "contact",
  });
  const options = linkTargets(nodes, [contactDocument], contactDocument.id, [
    CONTACTS_CONTAINER_ID,
  ]);
  const optionIds = options.map((option) => option.id);

  expect(optionIds).not.toContain(TRASH_CONTAINER_ID);
  expect(optionIds).toContain("user-container");
});

test("document move target options carry folder names and icons", () => {
  const trashedDocument = documentSummary({
    id: "trashed-doc",
    containerId: TRASH_CONTAINER_ID,
    documentKind: "note",
  });
  const options = moveTargets(nodes, [trashedDocument], trashedDocument.id);

  expect(options.find((option) => option.id === "user-container")).toEqual({
    id: "user-container",
    icon: "folder",
    label: "Documents",
  });
});

test("a contact in trash can be moved back into the contacts container", () => {
  const trashedContact = documentSummary({
    id: "trashed-contact",
    containerId: TRASH_CONTAINER_ID,
    documentKind: "contact",
  });
  const options = moveTargets(nodes, [trashedContact], trashedContact.id);

  expect(options.map((option) => option.id)).toContain(CONTACTS_CONTAINER_ID);
});

test("a custom contact in contacts can only be moved to trash", () => {
  const contactDocument = documentSummary({
    id: "local-contact-2",
    containerId: CONTACTS_CONTAINER_ID,
    documentKind: "contact",
  });
  const options = moveTargets(nodes, [contactDocument], contactDocument.id);

  expect(options).toEqual([
    {
      id: TRASH_CONTAINER_ID,
      icon: undefined,
      label: TRASH_CONTAINER_ID,
    },
  ]);
});

test("the self contact in contacts cannot be moved to trash", () => {
  const selfContactRulesContext = createExplorerContainerRulesContext({
    contactsContainerId: CONTACTS_CONTAINER_ID,
    contactsSystemSlot: CONTACTS_SLOT,
    currentOrganizationId: null,
    selfContactIdentity,
    trashSystemSlot: TRASH_SLOT,
  });
  const contactDocument = documentSummary({
    id: "self_contact_v1_abc",
    documentId: selfContactIdentity.identity.documentId,
    containerId: CONTACTS_CONTAINER_ID,
    documentKind: "contact",
  });
  const options = moveTargets(
    nodes,
    [contactDocument],
    contactDocument.id,
    selfContactRulesContext,
  );

  expect(options).toEqual([]);
});

test("the self contact cannot be moved out of a linked user container", () => {
  // Viewed via a link the self contact carries the user container's id, so the
  // container pin does not apply; the identity guard must still yield no move
  // targets — otherwise it could be moved to Trash, a delete-equivalent that
  // bypasses the self-contact delete protection.
  const selfContactRulesContext = createExplorerContainerRulesContext({
    contactsContainerId: CONTACTS_CONTAINER_ID,
    contactsSystemSlot: CONTACTS_SLOT,
    currentOrganizationId: null,
    selfContactIdentity,
    trashSystemSlot: TRASH_SLOT,
  });
  const linkedSelfContact = documentSummary({
    id: "self_contact_v1_abc",
    documentId: selfContactIdentity.identity.documentId,
    containerId: "user-container",
  });
  const options = moveTargets(
    nodes,
    [linkedSelfContact],
    linkedSelfContact.id,
    selfContactRulesContext,
  );

  expect(options).toEqual([]);
});

const ROSTER_PROFILES_CONTAINER_ID = "roster-profiles-container";
const ORGANIZATION_METADATA_CONTAINER_ID = "organization-metadata-container";

async function createBuiltInSystemContainerFixture(): Promise<{
  builtInNodes: ReadonlyArray<ContainerNode>;
  builtInRulesContext: ReturnType<typeof createExplorerContainerRulesContext>;
}> {
  const builtInSystemContainers = await deriveBuiltInSystemContainers({
    organizationId: "org-1",
  });
  const containerIdsByKind = {
    organizationMetadata: ORGANIZATION_METADATA_CONTAINER_ID,
    organizationRosterProfiles: ROSTER_PROFILES_CONTAINER_ID,
  } as const;

  return {
    builtInNodes: [
      ...nodes,
      ...builtInSystemContainers.map((builtInSystemContainer) =>
        containerNode({
          id: containerIdsByKind[builtInSystemContainer.kind],
          name: builtInSystemContainer.name,
          systemSlot: builtInSystemContainer.systemSlot,
        }),
      ),
    ],
    builtInRulesContext: createExplorerContainerRulesContext({
      builtInSystemContainers,
      contactsContainerId: CONTACTS_CONTAINER_ID,
      contactsSystemSlot: CONTACTS_SLOT,
      currentOrganizationId: null,
      selfContactIdentity,
      trashSystemSlot: TRASH_SLOT,
    }),
  };
}

test("built-in organization system containers are not offered as link targets", async () => {
  // The built-in system containers feature flag reveals Roster Profiles and
  // Organization Metadata in the tree. They are app-owned endpoints written by
  // the org workflows, so making them visible must not make them "Link
  // Document" destinations.
  const { builtInNodes, builtInRulesContext } =
    await createBuiltInSystemContainerFixture();
  const userDocument = documentSummary({
    id: "user-doc",
    containerId: "user-container",
    documentKind: "note",
  });

  const optionIds = linkTargets(
    builtInNodes,
    [userDocument],
    userDocument.id,
    ["user-container"],
    builtInRulesContext,
  ).map((option) => option.id);

  expect(optionIds).not.toContain(ROSTER_PROFILES_CONTAINER_ID);
  expect(optionIds).not.toContain(ORGANIZATION_METADATA_CONTAINER_ID);
  // A plain sibling container is still a valid link target.
  expect(optionIds).toContain("root-container");
});

test("built-in organization system containers remain move targets", async () => {
  // Only inbound links are blocked: the built-in containers carry no other
  // rules, so a revealed container still behaves like an ordinary folder for
  // moves. This is the deliberate scope of their rules — anything stricter
  // would fight the debugging the feature flag exists for.
  const { builtInNodes, builtInRulesContext } =
    await createBuiltInSystemContainerFixture();
  const userDocument = documentSummary({
    id: "user-doc",
    containerId: "user-container",
    documentKind: "note",
  });

  const optionIds = moveTargets(
    builtInNodes,
    [userDocument],
    userDocument.id,
    builtInRulesContext,
  ).map((option) => option.id);

  expect(optionIds).toContain(ROSTER_PROFILES_CONTAINER_ID);
  expect(optionIds).toContain(ORGANIZATION_METADATA_CONTAINER_ID);
});

test("a document in a plain container can be moved out", () => {
  const userDocument = documentSummary({
    id: "user-doc",
    containerId: "user-container",
  });
  const options = moveTargets(nodes, [userDocument], userDocument.id);

  const optionIds = options.map((option) => option.id);
  expect(optionIds).toContain(TRASH_CONTAINER_ID);
  expect(optionIds).not.toContain("user-container");
});

test("recovery is never a container, document move, or link target", () => {
  const nodesWithRecovery = [
    ...nodes,
    createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents"),
  ];
  const userDocument = documentSummary({ id: "user-doc" });
  const containerTargetIds = getMoveTargetOptions(
    nodesWithRecovery,
    "user-container",
    createExplorerTargetLookups(nodesWithRecovery, [userDocument]),
    rulesContext,
  ).map((option) => option.id);
  const documentMoveTargetIds = moveTargets(
    nodesWithRecovery,
    [userDocument],
    userDocument.id,
  ).map((option) => option.id);
  const documentLinkTargetIds = linkTargets(
    nodesWithRecovery,
    [userDocument],
    userDocument.id,
    ["user-container"],
  ).map((option) => option.id);

  expect(containerTargetIds).not.toContain(EXPLORER_ORPHANED_DOCUMENTS_ID);
  expect(documentMoveTargetIds).not.toContain(EXPLORER_ORPHANED_DOCUMENTS_ID);
  expect(documentLinkTargetIds).not.toContain(EXPLORER_ORPHANED_DOCUMENTS_ID);
});

test("system-slotted folders whose rules are unresolved are excluded from link, move, and folder-move targets", () => {
  const unresolvedRulesContext = createExplorerContainerRulesContext({
    contactsContainerId: null,
    contactsSystemSlot: null,
    currentOrganizationId: "org-1",
    selfContactIdentity,
    trashSystemSlot: null,
  });
  const photo = documentSummary({
    containerId: "user-container",
    documentKind: "file",
    id: "photo-doc",
  });
  const contact = documentSummary({
    containerId: "user-container",
    documentKind: "contact",
    id: "contact-doc",
  });

  const photoLinkIds = linkTargets(
    nodes,
    [photo],
    photo.id,
    ["user-container"],
    unresolvedRulesContext,
  ).map((option) => option.id);
  const contactLinkIds = linkTargets(
    nodes,
    [contact],
    contact.id,
    ["user-container"],
    unresolvedRulesContext,
  ).map((option) => option.id);
  const photoMoveIds = moveTargets(
    nodes,
    [photo],
    photo.id,
    unresolvedRulesContext,
  ).map((option) => option.id);
  const folderMoveIds = getMoveTargetOptions(
    nodes,
    "user-container",
    createExplorerTargetLookups(nodes, [photo]),
    unresolvedRulesContext,
  ).map((option) => option.id);

  expect(photoLinkIds).not.toContain(CONTACTS_CONTAINER_ID);
  expect(photoLinkIds).not.toContain(TRASH_CONTAINER_ID);
  expect(photoLinkIds).toContain("root-container");
  expect(contactLinkIds).not.toContain(CONTACTS_CONTAINER_ID);
  expect(photoMoveIds).not.toContain(CONTACTS_CONTAINER_ID);
  expect(photoMoveIds).not.toContain(TRASH_CONTAINER_ID);
  expect(photoMoveIds).toContain("root-container");
  expect(folderMoveIds).not.toContain(CONTACTS_CONTAINER_ID);
  expect(folderMoveIds).not.toContain(TRASH_CONTAINER_ID);
  expect(folderMoveIds).toContain("root-container");
});
