import { purgeOpfsBlobStore } from "@tearleads/client-sdk";

/**
 * Removes an identity's per-key OPFS blob namespace. Removes nothing once
 * `current` turns false.
 */
export async function purgeIdentityBlobStores(
  signingFingerprint: string,
  current: () => boolean = () => true,
): Promise<void> {
  await purgeOpfsBlobStore(signingFingerprint, current);
}
