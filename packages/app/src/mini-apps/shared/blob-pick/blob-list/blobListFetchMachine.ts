import type {
  BlobInfo,
  BlobInfoDocumentReference,
} from "@tearleads/client-sdk";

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

type FieldComparators<T> = {
  readonly [K in keyof T]: (left: T, right: T) => boolean;
};

function areBlobAttributionEventsEqual(
  left: ReadonlyArray<BlobVerifiedAttributionEvent> | undefined,
  right: ReadonlyArray<BlobVerifiedAttributionEvent> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((ev, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      ev.eventHash === other.eventHash &&
      ev.bindingId === other.bindingId &&
      ev.eventType === other.eventType &&
      ev.binderDeviceLabel === other.binderDeviceLabel &&
      ev.uploaderUserId === other.uploaderUserId &&
      ev.uploaderDeviceLabel === other.uploaderDeviceLabel &&
      ev.writeHeaderHash === other.writeHeaderHash
    );
  });
}

// Exhaustive comparator maps: adding a field to BlobInfo or
// BlobInfoDocumentReference without updating these breaks typecheck instead of
// silently reusing stale rows.
const BLOB_INFO_REFERENCE_COMPARATORS = Object.values({
  attachmentKind: (left, right) => left.attachmentKind === right.attachmentKind,
  binderDeviceId: (left, right) => left.binderDeviceId === right.binderDeviceId,
  binderDeviceLabel: (left, right) =>
    left.binderDeviceLabel === right.binderDeviceLabel,
  binderKeyFingerprint: (left, right) =>
    left.binderKeyFingerprint === right.binderKeyFingerprint,
  binderSignedAt: (left, right) => left.binderSignedAt === right.binderSignedAt,
  binderUserId: (left, right) => left.binderUserId === right.binderUserId,
  bindingId: (left, right) => left.bindingId === right.bindingId,
  blobId: (left, right) => left.blobId === right.blobId,
  byteLength: (left, right) => left.byteLength === right.byteLength,
  containerId: (left, right) => left.containerId === right.containerId,
  createdAt: (left, right) => left.createdAt === right.createdAt,
  documentIcon: (left, right) => left.documentIcon === right.documentIcon,
  documentId: (left, right) => left.documentId === right.documentId,
  documentKind: (left, right) => left.documentKind === right.documentKind,
  documentTitle: (left, right) => left.documentTitle === right.documentTitle,
  localId: (left, right) => left.localId === right.localId,
  mimeType: (left, right) => left.mimeType === right.mimeType,
  name: (left, right) => left.name === right.name,
  previousBindingId: (left, right) =>
    left.previousBindingId === right.previousBindingId,
  slotId: (left, right) => left.slotId === right.slotId,
  storageKey: (left, right) => left.storageKey === right.storageKey,
  updatedAt: (left, right) => left.updatedAt === right.updatedAt,
  uploaderDeviceId: (left, right) =>
    left.uploaderDeviceId === right.uploaderDeviceId,
  uploaderDeviceLabel: (left, right) =>
    left.uploaderDeviceLabel === right.uploaderDeviceLabel,
  uploaderKeyFingerprint: (left, right) =>
    left.uploaderKeyFingerprint === right.uploaderKeyFingerprint,
  uploaderSignedAt: (left, right) =>
    left.uploaderSignedAt === right.uploaderSignedAt,
  uploaderUserId: (left, right) => left.uploaderUserId === right.uploaderUserId,
} satisfies FieldComparators<BlobInfoDocumentReference>);

function areBlobInfoReferencesEqual(
  left: ReadonlyArray<BlobInfoDocumentReference>,
  right: ReadonlyArray<BlobInfoDocumentReference>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((ref, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      BLOB_INFO_REFERENCE_COMPARATORS.every((compare) => compare(ref, other))
    );
  });
}

const BLOB_INFO_COMPARATORS = Object.values({
  attributionEvents: (left, right) =>
    areBlobAttributionEventsEqual(
      left.attributionEvents,
      right.attributionEvents,
    ),
  blobId: (left, right) => left.blobId === right.blobId,
  byteLength: (left, right) => left.byteLength === right.byteLength,
  createdAt: (left, right) => left.createdAt === right.createdAt,
  documentCount: (left, right) => left.documentCount === right.documentCount,
  key: (left, right) => left.key === right.key,
  mimeType: (left, right) => left.mimeType === right.mimeType,
  name: (left, right) => left.name === right.name,
  organizationId: (left, right) => left.organizationId === right.organizationId,
  referenceCount: (left, right) => left.referenceCount === right.referenceCount,
  references: (left, right) =>
    areBlobInfoReferencesEqual(left.references, right.references),
  storageKey: (left, right) => left.storageKey === right.storageKey,
  updatedAt: (left, right) => left.updatedAt === right.updatedAt,
  uploaderDeviceId: (left, right) =>
    left.uploaderDeviceId === right.uploaderDeviceId,
  uploaderDeviceLabel: (left, right) =>
    left.uploaderDeviceLabel === right.uploaderDeviceLabel,
  uploaderKeyFingerprint: (left, right) =>
    left.uploaderKeyFingerprint === right.uploaderKeyFingerprint,
  uploaderSignedAt: (left, right) =>
    left.uploaderSignedAt === right.uploaderSignedAt,
  uploaderUserId: (left, right) => left.uploaderUserId === right.uploaderUserId,
} satisfies FieldComparators<BlobInfo>);

function areBlobInfoEqual(left: BlobInfo, right: BlobInfo): boolean {
  return BLOB_INFO_COMPARATORS.every((compare) => compare(left, right));
}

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
