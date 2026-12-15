import { bytesToBase64 } from "@tearleads/encoding";
import { createDocument, exportAllUpdates } from "@tearleads/loro";
import {
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "../../data/documents/documentKinds";
import {
  buildRosterProfileDocumentPatch,
  ROSTER_PROFILE_DOCUMENT_KIND,
} from "./profiles/rosterProfileMetadata";

export {
  DEFAULT_ROSTER_PROFILE_SELF_NICKNAME,
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
  getRosterProfileDocumentLocalId,
  ORGANIZATION_METADATA_CONTAINER_NAME,
  ORGANIZATION_ROSTER_PROFILE_CONTAINER_NAME,
  ROSTER_PROFILE_DOCUMENT_KIND,
} from "./profiles/rosterProfileMetadata";

export async function createInitializedRosterProfileDocument(input: {
  readonly encapsulationPublicKey: string;
  readonly isSelf: boolean;
  readonly nickname?: string | undefined;
  readonly userId: string;
}): Promise<{
  readonly initialUpdate: Uint8Array;
  readonly snapshot: string;
}> {
  // A create's ops go under a fresh peer: it writes once, and no other
  // member can know it before that write commits and claims it.
  const doc = await createDocument(crypto.randomUUID());
  initializeStoredDocumentKind(doc, ROSTER_PROFILE_DOCUMENT_KIND);
  writeStoredDocumentFields(doc, ROSTER_PROFILE_DOCUMENT_KIND, {
    ...buildRosterProfileDocumentPatch(input),
    ...(input.nickname ? { nickname: input.nickname } : {}),
  });

  const initialUpdate = exportAllUpdates(doc);

  return {
    initialUpdate,
    snapshot: bytesToBase64(initialUpdate),
  };
}
