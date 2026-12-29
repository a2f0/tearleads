import type { BlobStore } from "@tearleads/client-sdk";

export type AvatarUrlById = Readonly<Record<string, string>>;

export type AvatarSlotState =
  | {
      readonly request: object;
      readonly status: "loading";
      readonly storageKey: string;
    }
  | {
      /**
       * Source had no cached thumbnail yet and cannot fall back to raw bytes
       * (an oversized image or a PDF of any size); stays settled across sync
       * refreshes until `thumbnailChanged` fires.
       */
      readonly status: "awaiting-thumbnail";
      readonly storageKey: string;
    }
  | {
      /** A newer read for the same blob, shown once it finishes. */
      readonly reload: object | null;
      readonly status: "published";
      readonly storageKey: string;
      readonly url: string;
    };

export interface AvatarUrlLoadState {
  readonly blobStore: BlobStore | null;
  readonly slots: ReadonlyMap<string, AvatarSlotState>;
  /** The storage key each listed avatar should show, as of the last sync. */
  readonly targets: ReadonlyMap<string, string>;
  readonly urls: AvatarUrlById;
}

export interface AvatarLoadRequest {
  readonly id: string;
  readonly request: object;
  readonly storageKey: string;
}

export type AvatarUrlLoadEvent =
  | {
      readonly blobStore: BlobStore | null;
      readonly request: object;
      readonly targets: ReadonlyMap<string, string>;
      readonly type: "sync";
    }
  | {
      /** True when a null result is an expected wait for a thumbnail, not a failure. */
      readonly awaitingThumbnail?: boolean | undefined;
      readonly blobStore: BlobStore;
      readonly id: string;
      readonly request: object;
      readonly storageKey: string;
      readonly type: "resolved";
      readonly url: string | null;
    }
  | {
      /** A blob's thumbnail was drawn or dropped; null for every blob's. */
      readonly request: object;
      readonly storageKey: string | null;
      readonly type: "thumbnailChanged";
    }
  | { readonly type: "unmount" };

export interface AvatarUrlLoadTransition {
  readonly state: AvatarUrlLoadState;
  readonly toLoad: ReadonlyArray<AvatarLoadRequest>;
  readonly toRevoke: ReadonlyArray<string>;
}

const EMPTY_URLS: AvatarUrlById = {};
const EMPTY_SLOTS: ReadonlyMap<string, AvatarSlotState> = new Map();
const EMPTY_TARGETS: ReadonlyMap<string, string> = new Map();

export const INITIAL_AVATAR_URL_LOAD_STATE: AvatarUrlLoadState = {
  blobStore: null,
  slots: EMPTY_SLOTS,
  targets: EMPTY_TARGETS,
  urls: EMPTY_URLS,
};

/**
 * Whether a read for `load` from `blobStore` is still the one its avatar
 * waits for: the first read of a loading slot, or the reload of a shown one.
 */
export function isCurrentAvatarLoad(
  state: AvatarUrlLoadState,
  blobStore: BlobStore,
  load: AvatarLoadRequest,
): boolean {
  const slot = state.slots.get(load.id);
  if (state.blobStore !== blobStore || slot?.storageKey !== load.storageKey)
    return false;
  if (slot.status === "loading") return slot.request === load.request;
  if (slot.status === "published") return slot.reload === load.request;
  return false;
}

function snapshotPublishedUrls(
  slots: ReadonlyMap<string, AvatarSlotState>,
): AvatarUrlById {
  let hasPublished = false;
  const next: Record<string, string> = {};
  for (const [id, slot] of slots.entries()) {
    if (slot.status === "published") {
      next[id] = slot.url;
      hasPublished = true;
    }
  }
  return hasPublished ? next : EMPTY_URLS;
}

function transitionSync(
  state: AvatarUrlLoadState,
  event: Extract<AvatarUrlLoadEvent, { readonly type: "sync" }>,
): AvatarUrlLoadTransition {
  const sameStore = state.blobStore === event.blobStore;
  const nextSlots = new Map<string, AvatarSlotState>();
  const toRevoke: string[] = [];
  const toLoad: AvatarLoadRequest[] = [];
  let urlsChanged = false;
  let slotsChanged = !sameStore;

  for (const [id, slot] of state.slots.entries()) {
    if (sameStore && event.targets.get(id) === slot.storageKey) {
      nextSlots.set(id, slot);
      continue;
    }
    slotsChanged = true;
    if (slot.status === "published") {
      toRevoke.push(slot.url);
      urlsChanged = true;
    }
  }

  if (event.blobStore !== null) {
    for (const [id, storageKey] of event.targets.entries()) {
      if (nextSlots.has(id)) {
        continue;
      }
      slotsChanged = true;
      nextSlots.set(id, {
        request: event.request,
        status: "loading",
        storageKey,
      });
      toLoad.push({ id, request: event.request, storageKey });
    }
  }

  if (!slotsChanged) {
    return { state, toLoad, toRevoke };
  }

  return {
    state: {
      blobStore: event.blobStore,
      slots: nextSlots,
      targets: event.blobStore === null ? EMPTY_TARGETS : event.targets,
      urls: urlsChanged ? snapshotPublishedUrls(nextSlots) : state.urls,
    },
    toLoad,
    toRevoke,
  };
}

// Reads every listed avatar showing `storageKey` (or every avatar) again. A
// shown one keeps its URL until the new read finishes; one with nothing shown,
// such as an image too large to preview, starts loading.
function transitionThumbnailChanged(
  state: AvatarUrlLoadState,
  event: Extract<AvatarUrlLoadEvent, { readonly type: "thumbnailChanged" }>,
): AvatarUrlLoadTransition {
  const nextSlots = new Map(state.slots);
  const toLoad: AvatarLoadRequest[] = [];
  for (const [id, storageKey] of state.targets) {
    if (event.storageKey !== null && event.storageKey !== storageKey) continue;
    const slot = state.slots.get(id);
    nextSlots.set(
      id,
      slot?.status === "published"
        ? { ...slot, reload: event.request }
        : { request: event.request, status: "loading", storageKey },
    );
    toLoad.push({ id, request: event.request, storageKey });
  }
  return toLoad.length === 0
    ? { state, toLoad, toRevoke: [] }
    : { state: { ...state, slots: nextSlots }, toLoad, toRevoke: [] };
}

function transitionResolved(
  state: AvatarUrlLoadState,
  event: Extract<AvatarUrlLoadEvent, { readonly type: "resolved" }>,
): AvatarUrlLoadTransition {
  const slot = state.slots.get(event.id);
  if (!slot || !isCurrentAvatarLoad(state, event.blobStore, event)) {
    return {
      state,
      toLoad: [],
      toRevoke: event.url ? [event.url] : [],
    };
  }

  const nextSlots = new Map(state.slots);
  if (event.url === null) {
    // A failed reload keeps what is shown. A first read that skipped a too-large
    // original settles into `awaiting-thumbnail` so repeated syncs do not
    // re-read until `thumbnailChanged` fires; an unexpected failure clears the
    // slot so a later sync retries.
    if (slot.status === "published") {
      nextSlots.set(event.id, { ...slot, reload: null });
    } else if (event.awaitingThumbnail) {
      nextSlots.set(event.id, {
        status: "awaiting-thumbnail",
        storageKey: event.storageKey,
      });
    } else {
      nextSlots.delete(event.id);
    }
    return {
      state: { ...state, slots: nextSlots },
      toLoad: [],
      toRevoke: [],
    };
  }

  nextSlots.set(event.id, {
    reload: null,
    status: "published",
    storageKey: event.storageKey,
    url: event.url,
  });
  return {
    state: {
      ...state,
      slots: nextSlots,
      urls: snapshotPublishedUrls(nextSlots),
    },
    toLoad: [],
    toRevoke: slot.status === "published" ? [slot.url] : [],
  };
}

/**
 * Pure per-avatar URL load machine. Preserves published and in-flight slots
 * across unchanged sync refreshes, tags every in-flight load by store and
 * request identity so late results from an old store or dropped entry never
 * interfere and always revoke their URL, and clears failed/missing loads so a
 * subsequent sync can retry. A changed thumbnail reads its avatars again,
 * keeping each shown URL until the new one replaces it.
 */
export function transitionAvatarUrlLoad(
  state: AvatarUrlLoadState,
  event: AvatarUrlLoadEvent,
): AvatarUrlLoadTransition {
  switch (event.type) {
    case "sync":
      return transitionSync(state, event);
    case "resolved":
      return transitionResolved(state, event);
    case "thumbnailChanged":
      return transitionThumbnailChanged(state, event);
    case "unmount": {
      const toRevoke: string[] = [];
      for (const slot of state.slots.values()) {
        if (slot.status === "published") {
          toRevoke.push(slot.url);
        }
      }
      return {
        state: INITIAL_AVATAR_URL_LOAD_STATE,
        toLoad: [],
        toRevoke,
      };
    }
  }
}
