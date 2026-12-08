import type { ContinuityAssetReader } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { throwIfSeedAborted } from "@tearleads/app-domain/providers/seed/seedSession";
import type { BlobBytes } from "@tearleads/client-sdk";

/**
 * Browser static-asset reader for Continuity seed files (for example
 * `"/continuity"`). Caches fetched responses per run so each attachment is
 * downloaded once over HTTP while `loadContinuityAssetsFromReader` still
 * verifies size and SHA-256 against the manifest on every read.
 */
export function createContinuityAssetFetcher(
  baseUrl: string,
  signal?: AbortSignal | undefined,
): ContinuityAssetReader {
  const normalizedBase = baseUrl.replace(/\/+$/u, "");
  const cache = new Map<string, BlobBytes>();

  return async (relativePath: string): Promise<BlobBytes> => {
    throwIfSeedAborted(signal);
    const cached = cache.get(relativePath);
    if (cached) {
      return new Uint8Array(cached);
    }
    const url = `${normalizedBase}/${relativePath.replace(/^\/+/u, "")}`;
    const response = await fetch(url, signal ? { signal } : undefined);
    if (!response.ok) {
      throw new Error(
        `Could not load Continuity asset ${relativePath} (HTTP ${response.status}).`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    cache.set(relativePath, bytes);
    return new Uint8Array(bytes);
  };
}
