import type { BlobStore } from "@tearleads/client-sdk";
import { useMemo } from "react";
import { getOrCreateEngineBlobStore } from "../../../providers/engine/thumbnails/engineThumbnails";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { DocumentAvatarRef } from "./documentAvatarRef";
import { type AvatarUrlById, useAvatarUrls } from "./useAvatarUrls";

/** A listed document and the avatar its row carries, if any. */
export interface ListedDocument {
  readonly avatar?: DocumentAvatarRef | null | undefined;
  readonly localId: string;
}

/**
 * Object URLs for listed documents' avatars, keyed by local id. Each row
 * carries the avatar its projection recorded, so no document is opened. A
 * document without one, or whose avatar's bytes are not on this device yet,
 * has no entry, so its row shows the kind's fallback glyph. Avatars load
 * from the running client's blob store unless `blobStore` names another.
 */
export function useListedDocumentAvatarUrls(
  documents: ReadonlyArray<ListedDocument>,
  blobStore?: BlobStore | null,
): AvatarUrlById {
  const engineClient = useIdentityEngineClient();
  const runtimeBlobStore = useOptionalTearleadsRuntime()?.infra.blobStore;
  const defaultStore = engineClient
    ? getOrCreateEngineBlobStore(engineClient)
    : (runtimeBlobStore ?? null);
  const store = blobStore === undefined ? defaultStore : blobStore;
  const entries = useMemo(
    () =>
      documents.flatMap(({ avatar, localId }) =>
        avatar ? [{ avatar, id: localId }] : [],
      ),
    [documents],
  );
  return useAvatarUrls(entries, store);
}
