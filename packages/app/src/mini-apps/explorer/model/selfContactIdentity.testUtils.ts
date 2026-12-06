import {
  type ContainerNode,
  type DocumentSummary,
  deriveStableDocumentId,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type { SelfContactIdentityView } from "../../../stores/contacts/currentSelfContactIdentityState";
import { getSelfContactLocalId } from "../../../stores/contacts/selfContact";
import { createExplorerContainerRulesContext } from "./containerRules";

const SELF_IDENTITY_FINGERPRINT = "explorer-canonical-me";
export const SELF_IDENTITY_UPDATED_AT = "2026-06-01T00:00:00.000Z";

export const selfIdentityNodes: ReadonlyArray<ContainerNode> = [
  "contacts",
  "trash",
  "linked-folder",
  "destination",
].map((id) => ({
  id,
  kind: "container",
  name: id,
  organizationId: "identity-org",
  parentId: null,
  effectiveAccessLevel: id === "trash" ? "admin" : "write",
  systemSlot:
    id === "contacts" ? "contacts-slot" : id === "trash" ? "trash-slot" : null,
  syncState: syncedContainerDocumentObjectSyncState,
}));

export async function createReadySelfIdentity(
  isCurrent: () => boolean = () => true,
): Promise<Extract<SelfContactIdentityView, { status: "ready" }>> {
  const localId = getSelfContactLocalId(SELF_IDENTITY_FINGERPRINT);
  return {
    status: "ready",
    identity: {
      documentId: await deriveStableDocumentId(localId),
      localId,
      localIds: new Set([localId]),
    },
    isCurrent,
    runWhenCurrent: async (work) => (isCurrent() ? work() : null),
  };
}

/** No signing identity: no document is Me, admission binds authority only. */
export function createAbsentSelfIdentity(
  isCurrent: () => boolean = () => true,
): Extract<SelfContactIdentityView, { status: "absent" }> {
  return {
    status: "absent",
    isCurrent,
    runWhenCurrent: async (work) => (isCurrent() ? work() : null),
  };
}

export function createSelfIdentityRules(
  selfContactIdentity: SelfContactIdentityView,
) {
  return createExplorerContainerRulesContext({
    contactsContainerId: "contacts",
    contactsSystemSlot: "contacts-slot",
    currentOrganizationId: "identity-org",
    selfContactIdentity,
    trashSystemSlot: "trash-slot",
  });
}

export function identityDocument(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    id: "ordinary-local",
    documentId: "ordinary-document",
    documentKind: "note",
    containerId: "linked-folder",
    effectiveAccessLevel: "write",
    title: "Document",
    updatedAt: SELF_IDENTITY_UPDATED_AT,
    ...overrides,
  };
}
