import {
  blobThumbnailNamespace,
  purgeOpfsBlobStore,
} from "@tearleads/client-sdk";

/**
 * Removes an identity's local attachment bytes and the thumbnails drawn from
 * them. Each lives in its own OPFS namespace, and nothing else reclaims the
 * thumbnails once the identity's database is gone.
 */
export async function purgeIdentityBlobStores(
  signingFingerprint: string,
  current: () => boolean = () => true,
): Promise<void> {
  await purgeOpfsBlobStore(signingFingerprint, current);
  if (!current()) return;
  await purgeOpfsBlobStore(blobThumbnailNamespace(signingFingerprint), current);
}
