import { expect, test } from "bun:test";
import { deriveBuiltInSystemContainers } from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import { createCanonicalSelfContactIdentity } from "./canonicalSelfContact.testUtils";
import type { ExplorerContainerRulesContext } from "./containerRules";
import {
  CONTACTS_CONTAINER_ID,
  CONTACTS_SLOT,
  containerNode,
  documentSummary as createDocumentSummary,
  createTestRulesContext,
  TRASH_CONTAINER_ID,
  TRASH_SLOT,
} from "./containerRules.testUtils";
import {
  createExplorerTargetLookups,
  getDocumentLinkTargetOptions,
  getDocumentMoveTargetOptions,
  getMoveTargetOptions,
} from "./targetOptions";

const selfContactIdentity = await createCanonicalSelfContactIdentity("abc");

const rulesContext = createTestRulesContext({ selfContactIdentity });
// The same viewer before their organization has loaded.
const noOrganizationRulesContext = createTestRulesContext({
  currentOrganizationId: null,
  selfContactIdentity,
});

const nodes: ReadonlyArray<ContainerNode> = [
  containerNode({ id: "root-container", name: "/", parentId: null }),
  containerNode({ id: CONTACTS_CONTAINER_ID, systemSlot: CONTACTS_SLOT }),
  containerNode({ id: TRASH_CONTAINER_ID, systemSlot: TRASH_SLOT }),
  containerNode({ id: "user-container", icon: "folder", name: "Documents" }),
];

function documentSummary(
  overrides: Partial<DocumentSummary> & Pick<DocumentSummary, "id">,
): DocumentSummary {
  return createDocumentSummary({ containerId: "user-container", ...overrides });
}

interface TargetSetup {
  readonly context?: ExplorerContainerRulesContext;
  readonly links?: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly testNodes?: ReadonlyArray<ContainerNode>;
}

function moveTargets(
  document: DocumentSummary,
  {
    context = rulesContext,
    links = new Map(),
    testNodes = nodes,
  }: TargetSetup = {},
) {
  return getDocumentMoveTargetOptions(
    testNodes,
    document.id,
    createExplorerTargetLookups(testNodes, [document]),
    context,
    links,
  );
}

/** Where a document that is only in its own container may also be put. */
function linkTargets(
  document: DocumentSummary,
  { context = rulesContext, testNodes = nodes }: TargetSetup = {},
) {
  return getDocumentLinkTargetOptions(
    testNodes,
    document.id,
    document.containerId === null ? [] : [document.containerId],
    createExplorerTargetLookups(testNodes, [document]),
    context,
  );
}

function folderMoveTargets({
  context = rulesContext,
  testNodes = nodes,
}: TargetSetup) {
  return getMoveTargetOptions(
    testNodes,
    "user-container",
    createExplorerTargetLookups(testNodes, [
      documentSummary({ id: "user-doc" }),
    ]),
    context,
  );
}

const ids = (options: ReadonlyArray<{ id: string }>) =>
  options.map(({ id }) => id);

const userDocument = documentSummary({ documentKind: "note", id: "user-doc" });
const trashedDocument = documentSummary({
  containerId: TRASH_CONTAINER_ID,
  documentKind: "note",
  id: "trashed-doc",
});
const contactDocument = documentSummary({
  containerId: CONTACTS_CONTAINER_ID,
  documentKind: "contact",
  id: "local-contact-2",
});

test("a document in trash can be moved out to another container", () => {
  const optionIds = ids(moveTargets(trashedDocument));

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
  const links = new Map([["document-1", ["foreign-container"]]]);

  expect(moveTargets(linkedDocument, { links })).toEqual([]);
});

test("an unlinked null-container document can be moved from recovery", () => {
  const orphanedDocument = documentSummary({
    id: "orphaned-document",
    containerId: null,
  });
  const links = new Map([["document-1", []]]);

  expect(ids(moveTargets(orphanedDocument, { links }))).toContain(
    "user-container",
  );
});

test("a document in trash cannot be linked to another container", () => {
  expect(linkTargets(trashedDocument)).toEqual([]);
});

test("the trash container is not offered as a link target", () => {
  // The trash is a move-only system folder: a document reaches it by deletion,
  // never by linking. Linking a document that lives in a plain container must
  // therefore exclude the trash from the destination list, even though that same
  // document CAN be moved to the trash (see the move-target test below).
  const optionIds = ids(linkTargets(userDocument));

  expect(optionIds).not.toContain(TRASH_CONTAINER_ID);
  // A plain sibling container is still a valid link target.
  expect(optionIds).toContain("root-container");
});

test("a contact can be linked out of contacts but not into the trash", () => {
  // Mirrors the reported repro: right-clicking a contact and choosing "Link"
  // must not list the trash, while ordinary folders remain available.
  const optionIds = ids(linkTargets(contactDocument));

  expect(optionIds).not.toContain(TRASH_CONTAINER_ID);
  expect(optionIds).toContain("user-container");
});

test("document move target options carry folder names and icons", () => {
  const options = moveTargets(trashedDocument);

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
  expect(ids(moveTargets(trashedContact))).toContain(CONTACTS_CONTAINER_ID);
});

test("a custom contact in contacts can only be moved to trash", () => {
  expect(moveTargets(contactDocument)).toEqual([
    {
      id: TRASH_CONTAINER_ID,
      icon: undefined,
      label: TRASH_CONTAINER_ID,
    },
  ]);
});

test("the self contact in contacts cannot be moved to trash", () => {
  const selfContact = documentSummary({
    id: "self_contact_v1_abc",
    documentId: selfContactIdentity.identity.documentId,
    containerId: CONTACTS_CONTAINER_ID,
    documentKind: "contact",
  });
  expect(
    moveTargets(selfContact, { context: noOrganizationRulesContext }),
  ).toEqual([]);
});

test("the self contact cannot be moved out of a linked user container", () => {
  // Viewed via a link the self contact carries the user container's id, so the
  // container pin does not apply; the identity guard must still yield no move
  // targets — otherwise it could be moved to Trash, a delete-equivalent that
  // bypasses the self-contact delete protection.
  const linkedSelfContact = documentSummary({
    id: "self_contact_v1_abc",
    documentId: selfContactIdentity.identity.documentId,
    containerId: "user-container",
  });
  expect(
    moveTargets(linkedSelfContact, { context: noOrganizationRulesContext }),
  ).toEqual([]);
});

const ROSTER_PROFILES_CONTAINER_ID = "roster-profiles-container";
const ORGANIZATION_METADATA_CONTAINER_ID = "organization-metadata-container";

/** The built-in system containers shown in the tree, and their rules. */
async function createBuiltInSystemContainerSetup(): Promise<
  Required<Pick<TargetSetup, "context" | "testNodes">>
> {
  const builtInSystemContainers = await deriveBuiltInSystemContainers({
    organizationId: "org-1",
  });
  const containerIdsByKind = {
    organizationMetadata: ORGANIZATION_METADATA_CONTAINER_ID,
    organizationRosterProfiles: ROSTER_PROFILES_CONTAINER_ID,
  } as const;

  return {
    testNodes: [
      ...nodes,
      ...builtInSystemContainers.map((builtInSystemContainer) =>
        containerNode({
          id: containerIdsByKind[builtInSystemContainer.kind],
          name: builtInSystemContainer.name,
          systemSlot: builtInSystemContainer.systemSlot,
        }),
      ),
    ],
    context: createTestRulesContext({
      builtInSystemContainers,
      currentOrganizationId: null,
      selfContactIdentity,
    }),
  };
}

test("built-in organization system containers are not offered as link targets", async () => {
  // The built-in system containers feature flag reveals Roster Profiles and
  // Organization Metadata in the tree. They are app-owned endpoints written by
  // the org workflows, so making them visible must not make them "Link
  // Document" destinations.
  const setup = await createBuiltInSystemContainerSetup();

  const optionIds = ids(linkTargets(userDocument, setup));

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
  const setup = await createBuiltInSystemContainerSetup();

  const optionIds = ids(moveTargets(userDocument, setup));

  expect(optionIds).toContain(ROSTER_PROFILES_CONTAINER_ID);
  expect(optionIds).toContain(ORGANIZATION_METADATA_CONTAINER_ID);
});

test("a document in a plain container can be moved out", () => {
  const optionIds = ids(moveTargets(userDocument));
  expect(optionIds).toContain(TRASH_CONTAINER_ID);
  expect(optionIds).not.toContain("user-container");
});

test("recovery is never a container, document move, or link target", () => {
  const testNodes = [
    ...nodes,
    createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents"),
  ];

  for (const targets of [
    folderMoveTargets({ testNodes }),
    moveTargets(userDocument, { testNodes }),
    linkTargets(userDocument, { testNodes }),
  ]) {
    expect(targets).not.toBeEmpty();
    expect(ids(targets)).not.toContain(EXPLORER_ORPHANED_DOCUMENTS_ID);
  }
});

test("system-slotted folders whose rules are unresolved are excluded from link, move, and folder-move targets", () => {
  const context = createTestRulesContext({
    contactsContainerId: null,
    contactsSystemSlot: null,
    selfContactIdentity,
    trashSystemSlot: null,
  });
  const photo = documentSummary({ documentKind: "file", id: "photo-doc" });
  const contact = documentSummary({
    documentKind: "contact",
    id: "contact-doc",
  });

  for (const targets of [
    linkTargets(photo, { context }),
    moveTargets(photo, { context }),
    folderMoveTargets({ context }),
  ]) {
    expect(ids(targets)).not.toContain(CONTACTS_CONTAINER_ID);
    expect(ids(targets)).not.toContain(TRASH_CONTAINER_ID);
    expect(ids(targets)).toContain("root-container");
  }
  expect(ids(linkTargets(contact, { context }))).not.toContain(
    CONTACTS_CONTAINER_ID,
  );
});
