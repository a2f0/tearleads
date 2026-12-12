import type { BlobThumbnailSize, Thumbnails } from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import { useOptionalTearleads } from "../TearleadsProvider";

/**
 * A source's cached thumbnail as an object URL. `absent` means this device has
 * none for it (or no client is running), so a display shows what it showed
 * before thumbnails existed.
 */
export type CachedThumbnailUrl =
  | { readonly status: "absent"; readonly url: null }
  | { readonly status: "loading"; readonly url: null }
  | { readonly status: "ready"; readonly url: string };

const ABSENT: CachedThumbnailUrl = { status: "absent", url: null };
const LOADING: CachedThumbnailUrl = { status: "loading", url: null };

type ThumbnailReader = Pick<Thumbnails, "read" | "subscribeChanges">;

/**
 * Reads a source's thumbnail at one size, and reads it again whenever this
 * device draws or drops that source's thumbnails. A later read replaces the
 * shown URL only when it finishes, so a redraw never flashes a fallback.
 */
export function useCachedThumbnailUrlFrom(
  thumbnails: ThumbnailReader | null,
  storageKey: string | null,
  size: BlobThumbnailSize,
): CachedThumbnailUrl {
  const [state, setState] = useState<CachedThumbnailUrl>(
    thumbnails && storageKey ? LOADING : ABSENT,
  );

  useEffect(() => {
    if (!thumbnails || !storageKey) {
      setState(ABSENT);
      return;
    }
    let request = 0;
    let shown: string | null = null;
    const show = (next: CachedThumbnailUrl) => {
      if (shown) URL.revokeObjectURL(shown);
      shown = next.url;
      setState(next);
    };
    const read = () => {
      request += 1;
      const current = request;
      void thumbnails
        .read(storageKey, size)
        .catch(() => null)
        .then((thumbnail) => {
          if (current !== request) return;
          show(
            thumbnail
              ? {
                  status: "ready",
                  url: URL.createObjectURL(
                    new Blob([thumbnail.bytes], { type: thumbnail.mimeType }),
                  ),
                }
              : ABSENT,
          );
        });
    };
    setState(LOADING);
    read();
    const unsubscribe = thumbnails.subscribeChanges((changed) => {
      if (changed === storageKey) read();
    });
    return () => {
      request += 1;
      unsubscribe();
      if (shown) URL.revokeObjectURL(shown);
    };
  }, [size, storageKey, thumbnails]);

  return state;
}

/** {@link useCachedThumbnailUrlFrom} for the running client's thumbnails. */
export function useCachedThumbnailUrl(
  storageKey: string | null,
  size: BlobThumbnailSize,
): CachedThumbnailUrl {
  const tearleads = useOptionalTearleads();
  return useCachedThumbnailUrlFrom(
    tearleads?.thumbnails ?? null,
    storageKey,
    size,
  );
}
