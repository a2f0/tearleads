import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import type { BlobAccessManifest } from "./contentKeyTargetTypes";
import { targetArtifact } from "./contentKeyTargetWire";

/**
 * The hash a blob's access manifest is named by. `@tearleads/core`
 * normalizes the manifest and takes the hash
 * (`keying/container/kek/blob_manifest.rs`).
 */
export async function computeBlobAccessManifestHash(
  manifest: BlobAccessManifest,
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: {
      case: "blobAccessManifest",
      value: targetArtifact(manifest, "blob access manifest"),
    },
  });
  return digestHex(outcome);
}
