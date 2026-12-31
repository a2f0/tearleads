import type { BlobThumbnailSize, Thumbnails } from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import { getOrCreateEngineThumbnails } from "../../engine/thumbnails/engineThumbnails";
import { useIdentityEngineClient } from "../../engine/useIdentityEngineClient";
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
 * device draws or drops that source's thumbnails, or a database opens or
 * closes (a display may mount before one is ready). A later read replaces the
 * shown URL only when it finishes, so a redraw never flashes a fallback. The
 * result belongs to the source and client it was read for: once either
 * changes, the previous URL (already revoked) is never returned.
 */
export function useCachedThumbnailUrlFrom(
  thumbnails: ThumbnailReader | null,
  storageKey: string | null,
  size: BlobThumbnailSize,
): CachedThumbnailUrl {
  const key = thumbnails && storageKey ? `${storageKey}@${size}` : null;
  const [state, setState] = useState<{
    readonly key: string | null;
    readonly reader: ThumbnailReader | null;
    readonly value: CachedThumbnailUrl;
  }>({ key: null, reader: null, value: ABSENT });

  useEffect(() => {
    if (!thumbnails || !storageKey || key === null) return;
    let request = 0;
    let shown: string | null = null;
    const show = (next: CachedThumbnailUrl) => {
      if (shown) URL.revokeObjectURL(shown);
      shown = next.url;
      setState({ key, reader: thumbnails, value: next });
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
    read();
    const unsubscribe = thumbnails.subscribeChanges((changed) => {
      if (changed === null || changed === storageKey) read();
    });
    return () => {
      request += 1;
      unsubscribe();
      if (shown) URL.revokeObjectURL(shown);
    };
  }, [key, size, storageKey, thumbnails]);

  if (key === null) return ABSENT;
  return state.key === key && state.reader === thumbnails
    ? state.value
    : LOADING;
}

/** {@link useCachedThumbnailUrlFrom} for the running client's thumbnails. */
export function useCachedThumbnailUrl(
  storageKey: string | null,
  size: BlobThumbnailSize,
): CachedThumbnailUrl {
  const engineClient = useIdentityEngineClient();
  const tearleads = useOptionalTearleads();
  const thumbnails = engineClient
    ? getOrCreateEngineThumbnails(engineClient)
    : (tearleads?.thumbnails ?? null);
  return useCachedThumbnailUrlFrom(thumbnails, storageKey, size);
}
