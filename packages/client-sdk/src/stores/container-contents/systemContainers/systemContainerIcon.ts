import { encodeVersionVector, exportUpdatesSince } from "@tearleads/loro";
import { writeContainerMetadataValue } from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import {
  createDetachedContainerMetadataState,
  installDetachedContainerMetadataState,
} from "../../../workflows/container-contents/metadata/metadataStateIsolation";
import type { PersistContainerStateResult } from "../../../workflows/container-contents/remoteHydration";
import { removeMissingContainerState } from "../containerState/missingContainerState";
import type { ContainerWriteGuard } from "../remoteWrites/writeGeneration";
import { updateContainerContentsSnapshot } from "../state";
import type {
  ContainerContentsStoreSyncAgent,
  ContainerState,
} from "../syncAgent";
import type { ContainerContentsStoreState } from "../types";
import { isContainerMetadataReady } from "../utils";

type PersistSystemContainerIcon = (
  containerState: ContainerState,
  icon: string | null,
  update: Uint8Array,
) => Promise<PersistContainerStateResult["status"]>;

function normalizeSystemContainerIcon(
  icon: string | null | undefined,
): string | null {
  return icon?.trim() || null;
}

/**
 * Gives a system folder its icon when the folder holds a different one.
 *
 * A remote folder whose metadata has not been downloaded is left alone, and
 * reported as applied: its icon here is a placeholder, so there is nothing to
 * compare, and the download brings the icon its creator wrote. Editing it now
 * would race that download, in an order nothing fixes, and upload an edit
 * decided from a placeholder.
 *
 * The edit writes the icon and nothing else. A name read back from the
 * document and written again would be a second edit, and for a folder with no
 * name yet it would be the placeholder default, which can then win over the
 * creator's name on every device.
 */
export async function applySystemContainerIcon(input: {
  readonly containerState: ContainerState;
  readonly icon: string | null | undefined;
  readonly persistIcon: PersistSystemContainerIcon;
  readonly state: ContainerContentsStoreState;
  readonly syncAgent: ContainerContentsStoreSyncAgent;
  readonly isCurrent?: ContainerWriteGuard | undefined;
}): Promise<boolean> {
  const isCurrent = input.isCurrent ?? (() => true);
  if (!isContainerMetadataReady(input.containerState)) return true;
  const icon = normalizeSystemContainerIcon(input.icon);
  const currentIcon = input.containerState.container.icon ?? null;
  if (currentIcon === icon) {
    return true;
  }

  if (!isCurrent()) return false;
  const persistenceCandidate = await createDetachedContainerMetadataState(
    input.containerState,
  );
  if (!isCurrent()) return false;
  const sourceVersionVector = encodeVersionVector(persistenceCandidate.doc);
  writeContainerMetadataValue(persistenceCandidate.doc, { icon });
  const update = exportUpdatesSince(
    persistenceCandidate.doc,
    sourceVersionVector,
  );
  const persistenceStatus = await input.persistIcon(
    persistenceCandidate,
    icon,
    update,
  );
  if (persistenceStatus === "missing") {
    removeMissingContainerState(input.state, input.containerState);
  }
  if (persistenceStatus !== "persisted" || !isCurrent()) {
    return false;
  }
  installDetachedContainerMetadataState(
    input.containerState,
    persistenceCandidate,
    { preserveConcurrentMetadataEdit: true },
  );
  updateContainerContentsSnapshot(input.state);
  if (input.containerState.record.documentId) {
    input.syncAgent.scheduleSync();
  }
  return true;
}
