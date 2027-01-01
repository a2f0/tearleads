import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { deriveOrganizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import { listValidSystemSlotProfileDocumentIds } from "./profileDocumentValidity";

/**
 * Filters persisted roster pointers through the authoritative current link
 * set. This keeps corrupt or out-of-container pointers out of every directory
 * projection instead of asking clients to hydrate an unrelated document.
 */
export async function listValidRosterProfileDocumentIds(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly profileDocumentIds: readonly string[];
}): Promise<ReadonlySet<string>> {
  if (input.profileDocumentIds.length === 0) {
    return new Set();
  }
  return listValidSystemSlotProfileDocumentIds({
    executor: input.executor,
    organizationId: input.organizationId,
    profileDocumentIds: input.profileDocumentIds,
    systemSlot: await deriveOrganizationRosterProfileContainerSystemSlot({
      organizationId: input.organizationId,
    }),
  });
}
