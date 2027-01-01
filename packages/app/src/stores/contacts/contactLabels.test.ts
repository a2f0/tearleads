import { expect, test } from "bun:test";
import {
  deriveStableDocumentId,
  getRosterProfileDocumentLocalId,
} from "@tearleads/client-sdk";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import {
  findCurrentSelfContactLocalId,
  getViewerRelativeContactDocumentLabel,
} from "./contactLabels";
import type { SelfContactIdentityView } from "./currentSelfContactIdentityState";
import { getSelfContactLocalId } from "./selfContact";

const FINGERPRINT = "fp-123";
const USER_ID = "11111111-2222-3333-4444-555555555555";
const SELF_LOCAL_ID = getSelfContactLocalId(FINGERPRINT);
const CURRENT_SELF_IDENTITY = {
  status: "ready",
  identity: {
    documentId: await deriveStableDocumentId(SELF_LOCAL_ID),
    localId: SELF_LOCAL_ID,
    localIds: new Set([SELF_LOCAL_ID]),
  },
  isCurrent: () => true,
  runWhenCurrent: async (work) => work(),
} satisfies SelfContactIdentityView;

function viewerContactLabel(
  overrides: Partial<
    Parameters<typeof getViewerRelativeContactDocumentLabel>[0]
  > = {},
): string {
  return getViewerRelativeContactDocumentLabel({
    currentSigningFingerprint: FINGERPRINT,
    currentUserId: USER_ID,
    documentKind: "contact",
    fallbackLabel: USER_ID,
    localId: SELF_LOCAL_ID,
    ...overrides,
  });
}

test("resolves the unnamed self-contact to You when matched by fingerprint", () => {
  // Unnamed self-contacts project their userId (a UUID) as the title, so the
  // detail header would otherwise show the raw UUID.
  expect(viewerContactLabel()).toBe("You");
});

test("does not infer self identity from a userId-shaped local id", () => {
  expect(
    viewerContactLabel({
      currentSigningFingerprint: null,
      fallbackLabel: "Untitled contact",
      localId: USER_ID,
    }),
  ).toBe("Untitled contact");
});

test("resolves a recovered self-contact whose local id is the remote document id", () => {
  const recoveredLocalId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  expect(
    viewerContactLabel({
      currentSelfContactLocalId: recoveredLocalId,
      localId: recoveredLocalId,
    }),
  ).toBe("You");
});

test("does not infer self identity from a contact named as the current user id", () => {
  expect(
    viewerContactLabel({
      currentSelfContactLocalId: "recovered-self-contact",
      localId: "another-contact",
    }),
  ).toBe(USER_ID);
});

test("resolves an empty self-contact fallback to You", () => {
  expect(viewerContactLabel({ currentUserId: null, fallbackLabel: "" })).toBe(
    "You",
  );
});

test("keeps a named self-contact's own name instead of You", () => {
  expect(viewerContactLabel({ fallbackLabel: "Ada Lovelace" })).toBe(
    "Ada Lovelace",
  );
});

test("passes through another contact's label unchanged", () => {
  expect(
    viewerContactLabel({
      fallbackLabel: "other-user-uuid",
      localId: "other-local-id",
    }),
  ).toBe("other-user-uuid");
});

test("does not relabel non-contact documents even at the self local id", () => {
  expect(viewerContactLabel({ documentKind: "note" })).toBe(USER_ID);
});

function contactEntry(
  overrides: Partial<ContactEntry> & Pick<ContactEntry, "id">,
): ContactEntry {
  return {
    canWrite: true,
    encapsulationPublicKey: null,
    firstName: "",
    isSelf: false,
    lastName: "",
    nickname: "",
    userId: null,
    ...overrides,
  };
}

test("a same-user roster profile cannot replace canonical Me protection", async () => {
  const documentId = await deriveStableDocumentId(SELF_LOCAL_ID);
  const rosterId = await deriveStableDocumentId(
    getRosterProfileDocumentLocalId({
      organizationId: "contact-labels-personal-organization",
      userId: USER_ID,
    }),
  );
  const entries = [
    contactEntry({
      id: rosterId,
      documentId: rosterId,
      isSelf: true,
      userId: USER_ID,
    }),
    contactEntry({
      id: documentId,
      documentId,
      isSelf: true,
      userId: USER_ID,
    }),
  ];
  expect(findCurrentSelfContactLocalId(entries, CURRENT_SELF_IDENTITY)).toBe(
    documentId,
  );
});

test("selects canonical Me regardless of mutable self fields or write access", () => {
  const entries = [
    contactEntry({
      id: SELF_LOCAL_ID,
      documentId: "different-bound-document",
      isSelf: true,
      userId: USER_ID,
    }),
    contactEntry({ id: "other-user-self", isSelf: true, userId: "other-user" }),
    contactEntry({ id: "same-user-not-self", userId: USER_ID }),
    contactEntry({
      id: "read-only-canonical-alias",
      documentId: CURRENT_SELF_IDENTITY.identity.documentId,
      isSelf: false,
      userId: null,
      canWrite: false,
    }),
  ];

  expect(findCurrentSelfContactLocalId(entries, CURRENT_SELF_IDENTITY)).toBe(
    "read-only-canonical-alias",
  );
  expect(findCurrentSelfContactLocalId(entries, null)).toBeNull();
});

test("unresolved or expired identity never selects a projected self contact", () => {
  const entries = [
    contactEntry({ id: SELF_LOCAL_ID, isSelf: true, userId: USER_ID }),
  ];
  const identities: SelfContactIdentityView[] = [
    { status: "pending" },
    { status: "failed", error: new Error("identity unavailable") },
    { ...CURRENT_SELF_IDENTITY, isCurrent: () => false },
  ];
  for (const identity of identities) {
    expect(findCurrentSelfContactLocalId(entries, identity)).toBeNull();
  }
});
