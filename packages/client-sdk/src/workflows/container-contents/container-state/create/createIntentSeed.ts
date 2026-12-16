import type { PendingUpdateRecord } from "../../../../data/persistence/documents/records";
import {
  discardUnacceptedContainerMetadataUpdateIds,
  preRegisterMaterializedContainerMetadataUpdateIds,
} from "../../metadata/metadataSyncRegistrations";
import type { createRemoteContainer } from "../remote";

/**
 * Runs a seeded create with the seed's id registered as self-authored first,
 * as a metadata sync registers the ids it sends, so the create's own update
 * echo cannot arm the metadata sync the seed replaces. An id the create did
 * not commit is discarded.
 */
export async function withRegisteredMetadataSeed(
  locallyAcceptedUpdateIds: Set<string> | undefined,
  seed: PendingUpdateRecord | null,
  create: () => ReturnType<typeof createRemoteContainer>,
): ReturnType<typeof createRemoteContainer> {
  const registered: string[] = [];
  if (seed) {
    preRegisterMaterializedContainerMetadataUpdateIds(
      locallyAcceptedUpdateIds,
      registered,
      [seed.id],
    );
  }
  let accepted: string[] = [];
  try {
    const created = await create();
    if (created && typeof created !== "symbol" && created.metadataSeed) {
      accepted = [created.metadataSeed.updateId];
    }
    return created;
  } finally {
    discardUnacceptedContainerMetadataUpdateIds(
      locallyAcceptedUpdateIds,
      registered,
      accepted,
    );
  }
}
