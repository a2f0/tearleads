import {
  isAutomaticBlobPreviewAllowed,
  readAutomaticPreviewBlobBytes,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { BlobStore } from "@tearleads/client-sdk";
import { useEffect, useRef, useState } from "react";
import type { DocumentAvatarRef } from "./documentAvatarRef";

/** One document, keyed by its local id, and the avatar it has chosen. */
export interface AvatarEntry {
  avatar?: DocumentAvatarRef | null | undefined;
  id: string;
}

export type AvatarUrlById = Readonly<Record<string, string>>;

interface AvatarObjectUrlEntry {
  storageKey: string;
  url: string;
}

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
): Map<string, LoadableAvatar> {
  const targets = new Map<string, LoadableAvatar>();
  if (!blobStore) {
    return targets;
  }
  for (const entry of entries) {
    const avatar = getLoadableAvatar(entry);
    if (avatar) {
      targets.set(entry.id, avatar);
    }
  }
  return targets;
}

function snapshotAvatarUrls(
  published: ReadonlyMap<string, AvatarObjectUrlEntry>,
): AvatarUrlById {
  const nextUrlById: Record<string, string> = {};
  for (const [id, entry] of published.entries()) {
    nextUrlById[id] = entry.url;
  }
  return nextUrlById;
}

function pruneStaleAvatarUrls(
  published: Map<string, AvatarObjectUrlEntry>,
  targets: ReadonlyMap<string, LoadableAvatar>,
  sameStore: boolean,
): boolean {
  let changed = false;
  for (const [id, entry] of published.entries()) {
    if (sameStore && targets.get(id)?.storageKey === entry.storageKey) {
      continue;
    }
    URL.revokeObjectURL(entry.url);
    published.delete(id);
    changed = true;
  }
  return changed;
}

function revokeAvatarObjectUrls(
  objectUrls: ReadonlyMap<string, AvatarObjectUrlEntry>,
) {
  for (const entry of objectUrls.values()) {
    URL.revokeObjectURL(entry.url);
  }
}

async function loadAvatarObjectUrl(
  avatar: LoadableAvatar,
  blobStore: BlobStore,
): Promise<string | null> {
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
}

interface PendingAvatarLoad {
  avatar: LoadableAvatar;
  id: string;
}

function commitAvatarUrl(input: {
  id: string;
  published: Map<string, AvatarObjectUrlEntry>;
  setUrlById: (next: AvatarUrlById) => void;
  stillWanted: boolean;
  storageKey: string;
  url: string;
}): void {
  const { id, published, setUrlById, stillWanted, storageKey, url } = input;
  const existing = published.get(id);
  if (!stillWanted || existing?.storageKey === storageKey) {
    URL.revokeObjectURL(url);
    return;
  }
  if (existing) {
    URL.revokeObjectURL(existing.url);
  }
  published.set(id, { storageKey, url });
  setUrlById(snapshotAvatarUrls(published));
}

async function loadPendingAvatarUrls(input: {
  blobStore: BlobStore;
  blobStoreRef: { current: BlobStore | null };
  inFlight: Map<string, string>;
  mountedRef: { current: boolean };
  pending: ReadonlyArray<PendingAvatarLoad>;
  published: Map<string, AvatarObjectUrlEntry>;
  setUrlById: (next: AvatarUrlById) => void;
  targetsRef: { current: ReadonlyMap<string, LoadableAvatar> };
}): Promise<void> {
  const {
    blobStore,
    blobStoreRef,
    inFlight,
    mountedRef,
    pending,
    published,
    setUrlById,
    targetsRef,
  } = input;
  const isStillWanted = (id: string, storageKey: string) =>
    mountedRef.current &&
    blobStoreRef.current === blobStore &&
    targetsRef.current.get(id)?.storageKey === storageKey;
  const clearInFlight = (id: string, storageKey: string) => {
    if (inFlight.get(id) === storageKey) {
      inFlight.delete(id);
    }
  };

  for (const { avatar, id } of pending) {
    if (!isStillWanted(id, avatar.storageKey)) {
      clearInFlight(id, avatar.storageKey);
      continue;
    }

    let url: string | null = null;
    try {
      url = await loadAvatarObjectUrl(avatar, blobStore);
    } finally {
      clearInFlight(id, avatar.storageKey);
    }
    if (!url) {
      continue;
    }
    commitAvatarUrl({
      id,
      published,
      setUrlById,
      stillWanted: isStillWanted(id, avatar.storageKey),
      storageKey: avatar.storageKey,
      url,
    });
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
  const [urlById, setUrlById] = useState<AvatarUrlById>({});
  const objectUrlsRef = useRef(new Map<string, AvatarObjectUrlEntry>());
  const inFlightRef = useRef(new Map<string, string>());
  const targetsRef = useRef(new Map<string, LoadableAvatar>());
  const blobStoreRef = useRef<BlobStore | null>(blobStore);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current.clear();
      revokeAvatarObjectUrls(objectUrlsRef.current);
      objectUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const published = objectUrlsRef.current;
    const inFlight = inFlightRef.current;
    const targets = collectAvatarTargets(entries, blobStore);
    const sameStore = blobStoreRef.current === blobStore;
    blobStoreRef.current = blobStore;
    targetsRef.current = targets;

    if (!sameStore) {
      inFlight.clear();
    }
    if (pruneStaleAvatarUrls(published, targets, sameStore)) {
      setUrlById(snapshotAvatarUrls(published));
    }

    if (!blobStore) {
      return;
    }

    const pending: PendingAvatarLoad[] = [];
    for (const [id, avatar] of targets.entries()) {
      if (!published.has(id) && inFlight.get(id) !== avatar.storageKey) {
        inFlight.set(id, avatar.storageKey);
        pending.push({ avatar, id });
      }
    }
    if (pending.length === 0) {
      return;
    }

    void loadPendingAvatarUrls({
      blobStore,
      blobStoreRef,
      inFlight,
      mountedRef,
      pending,
      published,
      setUrlById,
      targetsRef,
    });
  }, [blobStore, entries]);

  return urlById;
}
