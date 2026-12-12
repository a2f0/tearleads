import {
  blobThumbnailNamespace,
  purgeOpfsBlobStore,
} from "@tearleads/client-sdk";

/**
 * Removes an identity's local attachment bytes and the thumbnails drawn from
 * them. Each lives in its own OPFS namespace, and nothing else reclaims the
 * thumbnails once the identity's database is gone, so both are attempted even
 * when one fails, and the first failure is rethrown. Each purge removes
 * nothing once `current` turns false.
 */
export async function purgeIdentityBlobStores(
  signingFingerprint: string,
  current: () => boolean = () => true,
): Promise<void> {
  const failures: unknown[] = [];
  for (const namespace of [
    signingFingerprint,
    blobThumbnailNamespace(signingFingerprint),
  ])
    await purgeOpfsBlobStore(namespace, current).catch((error: unknown) => {
      failures.push(error);
    });
  if (failures.length > 0) throw failures[0];
}
