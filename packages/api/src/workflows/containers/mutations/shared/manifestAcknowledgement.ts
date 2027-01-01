import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerReciteResponse } from "@tearleads/validators/response";
import { servedAccessManifestBundleDigest } from "../../../../access/read/accessManifestBundleDigest";
import type { StoredContainerRow } from "../types";

/** What every accepted container manifest is acknowledged with. */
export async function containerManifestAcknowledgement(
  container: StoredContainerRow,
  manifest: VerifiedContainerAccessManifest,
  manifestHead: { readonly epoch: number; readonly manifestHash: string },
): Promise<ContainerReciteResponse> {
  return {
    ...(isContainerSystemSlot(container.systemSlot)
      ? { systemSlot: container.systemSlot }
      : {}),
    bundleDigest: await servedAccessManifestBundleDigest(manifest),
    containerId: manifest.state.containerId,
    createdAt: container.createdAt.toISOString(),
    organizationId: manifest.state.organizationId,
    parentId: manifest.state.parentContainerId,
    updatedAt: container.updatedAt.toISOString(),
    eventHash: manifest.event.eventHash,
    manifestHead: {
      epoch: manifestHead.epoch,
      manifestHash: manifestHead.manifestHash,
      previousManifestHash: manifest.state.previousManifestHash,
    },
  };
}
