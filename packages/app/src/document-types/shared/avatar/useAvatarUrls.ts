import {
  isAutomaticBlobPreviewAllowed,
  readAutomaticPreviewBlobBytes,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import {
  type BlobStore,
  isBlobThumbnailSourceType,
  type Thumbnails,
} from "@tearleads/client-sdk";
import { useEffect, useRef, useState } from "react";
import { getOrCreateEngineThumbnails } from "../../../providers/engine/engineThumbnails";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  type AvatarLoadRequest,
  type AvatarUrlById,
  type AvatarUrlLoadEvent,
  type AvatarUrlLoadState,
  INITIAL_AVATAR_URL_LOAD_STATE,
  isCurrentAvatarLoad,
  transitionAvatarUrlLoad,
} from "./avatarUrlLoadMachine";
import type { DocumentAvatarRef } from "./documentAvatarRef";

/** One document, keyed by its local id, and the avatar it has chosen. */
export interface AvatarEntry {
  avatar?: DocumentAvatarRef | null | undefined;
  id: string;
}

export type { AvatarUrlById };

/** Where avatars' cached thumbnails come from. */
export type AvatarThumbnailReader = Pick<
  Thumbnails,
  "read" | "subscribeChanges"
>;

type LoadableAvatar = DocumentAvatarRef & { storageKey: string };

function isNormalizedImageMimeType(
  mimeType: string | null | undefined,
): boolean {
  const essence = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return essence.startsWith("image/");
}

function getLoadableAvatar(entry: AvatarEntry): LoadableAvatar | null {
  const avatar = entry.avatar;
  if (
    !avatar?.storageKey ||
    (!isNormalizedImageMimeType(avatar.mimeType) &&
      !isBlobThumbnailSourceType(avatar.mimeType))
  ) {
    return null;
  }

  return { ...avatar, storageKey: avatar.storageKey };
}

function collectAvatarTargets(
  entries: ReadonlyArray<AvatarEntry>,
  blobStore: BlobStore | null,
): {
  avatarsById: Map<string, LoadableAvatar>;
  storageKeysById: Map<string, string>;
} {
  const avatarsById = new Map<string, LoadableAvatar>();
  const storageKeysById = new Map<string, string>();
  if (!blobStore) {
    return { avatarsById, storageKeysById };
  }
  for (const entry of entries) {
    const avatar = getLoadableAvatar(entry);
    if (avatar) {
      avatarsById.set(entry.id, avatar);
      storageKeysById.set(entry.id, avatar.storageKey);
    }
  }
  return { avatarsById, storageKeysById };
}

function objectUrl(bytes: Uint8Array<ArrayBuffer>, mimeType: string): string {
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}

// The avatar's small cached thumbnail when this device drew one, else the
// image itself when it is small enough to preview automatically.
async function loadAvatarObjectUrl(
  avatar: LoadableAvatar,
  blobStore: BlobStore,
  thumbnails: AvatarThumbnailReader | null,
): Promise<{
  readonly awaitingThumbnail: boolean;
  readonly url: string | null;
}> {
  try {
    // Without a reader, the original's read starts at once. Only a clean null
    // response settles a thumbnail-capable avatar into `awaiting-thumbnail`; a
    // rejected read leaves the slot clear so a later sync retries. Non-thumbnail
    // image avatars (such as SVG gallery photos) skip thumbnail lookup and fall
    // through to the small-image read directly.
    const canHaveThumbnail = isBlobThumbnailSourceType(avatar.mimeType);
    let thumbnailReadSucceeded = true;
    const thumbnail =
      thumbnails && canHaveThumbnail
        ? await thumbnails.read(avatar.storageKey, "small").catch(() => {
            thumbnailReadSucceeded = false;
            return null;
          })
        : null;
    if (thumbnail) {
      return {
        awaitingThumbnail: false,
        url: objectUrl(thumbnail.bytes, thumbnail.mimeType),
      };
    }
    if (
      !isNormalizedImageMimeType(avatar.mimeType) ||
      !isAutomaticBlobPreviewAllowed(avatar)
    ) {
      return {
        awaitingThumbnail:
          canHaveThumbnail && thumbnails !== null && thumbnailReadSucceeded,
        url: null,
      };
    }
    const blobBytes = await readAutomaticPreviewBlobBytes(
      blobStore,
      avatar.storageKey,
    );
    return {
      awaitingThumbnail: false,
      url: blobBytes
        ? objectUrl(blobBytes, avatar.mimeType ?? "application/octet-stream")
        : null,
    };
  } catch {
    return { awaitingThumbnail: false, url: null };
  }
}

/**
 * Map each document's avatar to an object URL: its cached thumbnail, else the
 * image itself. Reuses URLs while the storage key is unchanged, preserves
 * in-flight reads across sync-driven entry refreshes so already-decrypted
 * avatars are never discarded or re-read, keeps the same map reference when
 * nothing changed, and reads an avatar again when its thumbnail is drawn or
 * a database opens, showing the old URL until the new one is ready.
 */
export function useAvatarUrlsFrom(
  entries: ReadonlyArray<AvatarEntry>,
  blobStore: BlobStore | null,
  thumbnails: AvatarThumbnailReader | null,
): AvatarUrlById {
  const [urlById, setUrlById] = useState<AvatarUrlById>(
    INITIAL_AVATAR_URL_LOAD_STATE.urls,
  );
  const stateRef = useRef<AvatarUrlLoadState>(INITIAL_AVATAR_URL_LOAD_STATE);
  const avatarsRef = useRef(new Map<string, LoadableAvatar>());

  const send = useRef((event: AvatarUrlLoadEvent) => {
    const previous = stateRef.current;
    const transition = transitionAvatarUrlLoad(previous, event);
    stateRef.current = transition.state;
    for (const url of transition.toRevoke) {
      URL.revokeObjectURL(url);
    }
    if (transition.state.urls !== previous.urls) {
      setUrlById(transition.state.urls);
    }
    return transition;
  }).current;

  // Reads each requested avatar in turn, skipping any no longer awaited.
  const load = useRef(
    (
      toLoad: ReadonlyArray<AvatarLoadRequest>,
      store: BlobStore,
      reader: AvatarThumbnailReader | null,
    ) => {
      void (async () => {
        for (const item of toLoad) {
          if (!isCurrentAvatarLoad(stateRef.current, store, item)) continue;
          const avatar = avatarsRef.current.get(item.id);
          const resolved =
            avatar?.storageKey === item.storageKey
              ? await loadAvatarObjectUrl(avatar, store, reader)
              : { awaitingThumbnail: false, url: null };
          send({
            ...item,
            awaitingThumbnail: resolved.awaitingThumbnail,
            blobStore: store,
            type: "resolved",
            url: resolved.url,
          });
        }
      })();
    },
  ).current;

  useEffect(() => {
    return () => {
      send({ type: "unmount" });
    };
  }, [send]);

  useEffect(() => {
    const { avatarsById, storageKeysById } = collectAvatarTargets(
      entries,
      blobStore,
    );
    avatarsRef.current = avatarsById;
    const { toLoad } = send({
      blobStore,
      request: {},
      targets: storageKeysById,
      type: "sync",
    });
    if (blobStore && toLoad.length > 0) load(toLoad, blobStore, thumbnails);
  }, [blobStore, entries, load, send, thumbnails]);

  useEffect(() => {
    if (!blobStore || !thumbnails) return;
    return thumbnails.subscribeChanges((storageKey) => {
      const { toLoad } = send({
        request: {},
        storageKey,
        type: "thumbnailChanged",
      });
      load(toLoad, blobStore, thumbnails);
    });
  }, [blobStore, load, send, thumbnails]);

  return urlById;
}

/** {@link useAvatarUrlsFrom} with the running client's thumbnails. */
export function useAvatarUrls(
  entries: ReadonlyArray<AvatarEntry>,
  blobStore: BlobStore | null,
): AvatarUrlById {
  const engineClient = useIdentityEngineClient();
  const legacyThumbnails = useOptionalTearleads()?.thumbnails ?? null;
  const thumbnails = engineClient
    ? getOrCreateEngineThumbnails(engineClient)
    : legacyThumbnails;
  return useAvatarUrlsFrom(entries, blobStore, thumbnails);
}
