import type { BlobStore } from "@tearleads/client-sdk";

export type AvatarUrlById = Readonly<Record<string, string>>;

export type AvatarSlotState =
  | {
      readonly request: object;
      readonly status: "loading";
      readonly storageKey: string;
    }
  | {
      readonly status: "published";
      readonly storageKey: string;
      readonly url: string;
    };

export interface AvatarUrlLoadState {
  readonly blobStore: BlobStore | null;
  readonly slots: ReadonlyMap<string, AvatarSlotState>;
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
      readonly blobStore: BlobStore;
      readonly id: string;
      readonly request: object;
      readonly storageKey: string;
      readonly type: "resolved";
      readonly url: string | null;
    }
  | { readonly type: "unmount" };

export interface AvatarUrlLoadTransition {
  readonly state: AvatarUrlLoadState;
  readonly toLoad: ReadonlyArray<AvatarLoadRequest>;
  readonly toRevoke: ReadonlyArray<string>;
}

const EMPTY_URLS: AvatarUrlById = {};
const EMPTY_SLOTS: ReadonlyMap<string, AvatarSlotState> = new Map();

export const INITIAL_AVATAR_URL_LOAD_STATE: AvatarUrlLoadState = {
  blobStore: null,
  slots: EMPTY_SLOTS,
  urls: EMPTY_URLS,
};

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
      urls: urlsChanged ? snapshotPublishedUrls(nextSlots) : state.urls,
    },
    toLoad,
    toRevoke,
  };
}

function transitionResolved(
  state: AvatarUrlLoadState,
  event: Extract<AvatarUrlLoadEvent, { readonly type: "resolved" }>,
): AvatarUrlLoadTransition {
  const slot = state.slots.get(event.id);
  const isCurrent =
    state.blobStore === event.blobStore &&
    slot?.status === "loading" &&
    slot.request === event.request &&
    slot.storageKey === event.storageKey;

  if (!isCurrent) {
    return {
      state,
      toLoad: [],
      toRevoke: event.url ? [event.url] : [],
    };
  }

  const nextSlots = new Map(state.slots);
  if (event.url === null) {
    nextSlots.delete(event.id);
    return {
      state: { ...state, slots: nextSlots },
      toLoad: [],
      toRevoke: [],
    };
  }

  nextSlots.set(event.id, {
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
    toRevoke: [],
  };
}

/**
 * Pure per-avatar URL load machine. Preserves published and in-flight slots
 * across unchanged sync refreshes, tags every in-flight load by store and
 * request identity so late results from an old store or dropped entry never
 * interfere and always revoke their URL, and clears failed/missing loads so a
 * subsequent sync can retry.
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
