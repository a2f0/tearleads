import {
  isAutomaticBlobPreviewAllowed,
  readAutomaticPreviewBlobBytes,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { BlobStore } from "@tearleads/client-sdk";
import { useEffect, useRef, useState } from "react";
import {
  type AvatarUrlById,
  type AvatarUrlLoadEvent,
  type AvatarUrlLoadState,
  INITIAL_AVATAR_URL_LOAD_STATE,
  transitionAvatarUrlLoad,
} from "./avatarUrlLoadMachine";
import type { DocumentAvatarRef } from "./documentAvatarRef";

/** One document, keyed by its local id, and the avatar it has chosen. */
export interface AvatarEntry {
  avatar?: DocumentAvatarRef | null | undefined;
  id: string;
}

export type { AvatarUrlById };

type LoadableAvatar = DocumentAvatarRef & { storageKey: string };

function getLoadableAvatar(entry: AvatarEntry): LoadableAvatar | null {
  const avatar = entry.avatar;
  if (
    !avatar?.storageKey ||
    avatar.mimeType?.startsWith("image/") !== true ||
    !isAutomaticBlobPreviewAllowed(avatar)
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

async function loadAvatarObjectUrl(
  avatar: LoadableAvatar,
  blobStore: BlobStore,
): Promise<string | null> {
  try {
    const blobBytes = await readAutomaticPreviewBlobBytes(
      blobStore,
      avatar.storageKey,
    );
    if (!blobBytes) {
      return null;
    }

    return URL.createObjectURL(
      new Blob([blobBytes], {
        type: avatar.mimeType ?? "application/octet-stream",
      }),
    );
  } catch {
    return null;
  }
}

// Map each document's avatar blob to an object URL, reusing URLs while the
// storage key is unchanged, preserving in-flight reads across sync-driven entry
// refreshes so already-decrypted avatars are never discarded or re-read, and
// keeping the same map reference when nothing changed.
export function useAvatarUrls(
  entries: ReadonlyArray<AvatarEntry>,
  blobStore: BlobStore | null,
): AvatarUrlById {
  const [urlById, setUrlById] = useState<AvatarUrlById>(
    INITIAL_AVATAR_URL_LOAD_STATE.urls,
  );
  const stateRef = useRef<AvatarUrlLoadState>(INITIAL_AVATAR_URL_LOAD_STATE);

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
    const { toLoad } = send({
      blobStore,
      request: {},
      targets: storageKeysById,
      type: "sync",
    });

    if (!blobStore || toLoad.length === 0) {
      return;
    }

    void (async () => {
      for (const item of toLoad) {
        const currentSlot = stateRef.current.slots.get(item.id);
        if (
          stateRef.current.blobStore !== blobStore ||
          currentSlot?.status !== "loading" ||
          currentSlot.request !== item.request
        ) {
          continue;
        }
        const avatar = avatarsById.get(item.id);
        const url = avatar
          ? await loadAvatarObjectUrl(avatar, blobStore)
          : null;
        send({
          blobStore,
          id: item.id,
          request: item.request,
          storageKey: item.storageKey,
          type: "resolved",
          url,
        });
      }
    })();
  }, [blobStore, entries, send]);

  return urlById;
}
