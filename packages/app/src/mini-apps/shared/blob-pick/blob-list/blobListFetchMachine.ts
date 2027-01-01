import type {
  BlobInfo,
  BlobInfoDocumentReference,
} from "@tearleads/client-sdk";
import { sameFields, sameItems } from "../../../../utils/equality";

type BlobVerifiedAttributionEvent = NonNullable<
  BlobInfo["attributionEvents"]
>[number];

export interface BlobInfoListState {
  error: string | null;
  isLoading: boolean;
  offset: number;
  rows: ReadonlyArray<BlobInfo>;
  totalCount: number;
}

export type BlobInfoFetchState =
  | {
      readonly list: BlobInfoListState;
      readonly status: "idle";
    }
  | {
      readonly list: BlobInfoListState;
      readonly requestKey: string;
      readonly status: "loading";
    }
  | {
      readonly list: BlobInfoListState;
      readonly requestKey: string;
      readonly status: "settled";
    }
  | {
      readonly list: BlobInfoListState;
      readonly status: "error";
    };

export type BlobInfoFetchEvent =
  | { readonly requestKey: string; readonly type: "start" }
  | {
      readonly offset: number;
      readonly requestKey: string;
      readonly rows: ReadonlyArray<BlobInfo>;
      readonly totalCount: number;
      readonly type: "settled";
    }
  | {
      readonly error: string;
      readonly offset: number;
      readonly type: "failed";
    };

export const INITIAL_BLOB_INFO_FETCH_STATE: BlobInfoFetchState = {
  list: {
    error: null,
    isLoading: false,
    offset: 0,
    rows: [],
    totalCount: 0,
  },
  status: "idle",
};

function isSameBlobAttributionEvent(
  left: BlobVerifiedAttributionEvent,
  right: BlobVerifiedAttributionEvent,
): boolean {
  return (
    left.eventHash === right.eventHash &&
    left.bindingId === right.bindingId &&
    left.eventType === right.eventType &&
    left.binderDeviceLabel === right.binderDeviceLabel &&
    left.uploaderUserId === right.uploaderUserId &&
    left.uploaderDeviceLabel === right.uploaderDeviceLabel &&
    left.writeHeaderHash === right.writeHeaderHash
  );
}

const isSameBlobInfoReference = sameFields<BlobInfoDocumentReference>({
  attachmentKind: "identical",
  binderDeviceId: "identical",
  binderDeviceLabel: "identical",
  binderKeyFingerprint: "identical",
  binderSignedAt: "identical",
  binderUserId: "identical",
  bindingId: "identical",
  blobId: "identical",
  byteLength: "identical",
  containerId: "identical",
  createdAt: "identical",
  documentIcon: "identical",
  documentId: "identical",
  documentKind: "identical",
  documentTitle: "identical",
  localId: "identical",
  mimeType: "identical",
  name: "identical",
  previousBindingId: "identical",
  slotId: "identical",
  storageKey: "identical",
  updatedAt: "identical",
  uploaderDeviceId: "identical",
  uploaderDeviceLabel: "identical",
  uploaderKeyFingerprint: "identical",
  uploaderSignedAt: "identical",
  uploaderUserId: "identical",
});

const areBlobInfoEqual = sameFields<BlobInfo>({
  attributionEvents: (left, right) =>
    sameItems(left, right, isSameBlobAttributionEvent),
  blobId: "identical",
  byteLength: "identical",
  createdAt: "identical",
  documentCount: "identical",
  key: "identical",
  mimeType: "identical",
  name: "identical",
  organizationId: "identical",
  referenceCount: "identical",
  references: (left, right) => sameItems(left, right, isSameBlobInfoReference),
  storageKey: "identical",
  updatedAt: "identical",
  uploaderDeviceId: "identical",
  uploaderDeviceLabel: "identical",
  uploaderKeyFingerprint: "identical",
  uploaderSignedAt: "identical",
  uploaderUserId: "identical",
});

// Keep previous row references (and skip state updates when the whole page is
// unchanged) so background sync refreshes do not re-render or churn object
// identities for blobs whose metadata has not changed.
export function reconcileBlobInfoListState(
  current: BlobInfoListState,
  next: {
    offset: number;
    rows: ReadonlyArray<BlobInfo>;
    totalCount: number;
  },
): BlobInfoListState {
  const previousByKey = new Map(current.rows.map((row) => [row.key, row]));
  const rows = next.rows.map((row) => {
    const previous = previousByKey.get(row.key);
    return previous && areBlobInfoEqual(previous, row) ? previous : row;
  });
  const rowsUnchanged =
    rows.length === current.rows.length &&
    rows.every((row, index) => row === current.rows[index]);

  if (
    rowsUnchanged &&
    current.error === null &&
    !current.isLoading &&
    current.offset === next.offset &&
    current.totalCount === next.totalCount
  ) {
    return current;
  }

  return {
    error: null,
    isLoading: false,
    offset: next.offset,
    rows,
    totalCount: next.totalCount,
  };
}

export function transitionBlobInfoFetch(
  state: BlobInfoFetchState,
  event: BlobInfoFetchEvent,
): BlobInfoFetchState {
  switch (event.type) {
    case "start":
      if (state.status === "loading" && state.requestKey === event.requestKey) {
        return state;
      }
      // Keep the settled view steady (without flashing a loading state) when
      // refreshing the same query (even when empty) or while non-empty rows are
      // already on screen.
      if (
        state.status === "settled" &&
        (state.requestKey === event.requestKey || state.list.rows.length > 0)
      ) {
        return state;
      }
      return {
        list: { ...state.list, error: null, isLoading: true },
        requestKey: event.requestKey,
        status: "loading",
      };
    case "settled": {
      const nextList = reconcileBlobInfoListState(state.list, {
        offset: event.offset,
        rows: event.rows,
        totalCount: event.totalCount,
      });
      if (
        state.status === "settled" &&
        state.requestKey === event.requestKey &&
        nextList === state.list
      ) {
        return state;
      }
      return {
        list: nextList,
        requestKey: event.requestKey,
        status: "settled",
      };
    }
    case "failed":
      return {
        list: {
          error: event.error,
          isLoading: false,
          offset: event.offset,
          rows: [],
          totalCount: 0,
        },
        status: "error",
      };
  }
}
