import {
  isAutomaticBlobPreviewAllowed,
  isImageDocumentAttachmentBlob,
  isPdfMimeType,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CachedThumbnailUrl,
  useCachedThumbnailUrl,
} from "../../../../providers/sdk/thumbnails/useCachedThumbnailUrl";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";

const BLOB_TEXT_PREVIEW_LIMIT = 64 * 1024;

// The detail screen's read of a blob's bytes: a text preview for text-ish MIME
// types, the bytes themselves for a PDF (the inline PDF viewer renders from
// bytes, not a URL), an object URL for anything the browser can render inline,
// and the list's thumbnails. Kept apart from the list state, which only ever
// reads metadata.
export type BlobPreviewState =
  | { status: "idle"; text: null; truncated: false; url: null }
  | { status: "loading"; text: null; truncated: false; url: null }
  | { status: "missing"; text: null; truncated: false; url: null }
  | { status: "error"; error: string; text: null; truncated: false; url: null }
  | {
      status: "ready";
      byteLength: number;
      pdfBytes: Uint8Array<ArrayBuffer> | null;
      text: string | null;
      truncated: boolean;
      url: string | null;
    };

function isTextMimeType(mimeType: string | null): boolean {
  return (
    mimeType?.startsWith("text/") === true ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType === "application/javascript" ||
    mimeType === "image/svg+xml"
  );
}

function decodePreviewText(bytes: Uint8Array<ArrayBuffer>): {
  text: string;
  truncated: boolean;
} {
  const truncated = bytes.byteLength > BLOB_TEXT_PREVIEW_LIMIT;
  // subarray returns a view rather than copying; we only read it to decode.
  const previewBytes = truncated
    ? bytes.subarray(0, BLOB_TEXT_PREVIEW_LIMIT)
    : bytes;

  return {
    text: new TextDecoder().decode(previewBytes),
    truncated,
  };
}

const IDLE_BLOB_PREVIEW: BlobPreviewState = {
  status: "idle",
  text: null,
  truncated: false,
  url: null,
};

function readyWithoutPreview(
  current: BlobPreviewState,
  byteLength: number,
): BlobPreviewState {
  if (
    current.status === "ready" &&
    current.url === null &&
    current.pdfBytes === null &&
    current.text === null &&
    !current.truncated &&
    current.byteLength === byteLength
  ) {
    return current;
  }

  return {
    byteLength,
    pdfBytes: null,
    status: "ready",
    text: null,
    truncated: false,
    url: null,
  };
}

async function readBlobPreview(input: {
  blobStore: BlobStore;
  mimeType: string | null;
  storageKey: string;
}): Promise<{ objectUrl: string | null; state: BlobPreviewState }> {
  const bytes = await input.blobStore.readBytes(input.storageKey);
  if (!bytes) {
    return {
      objectUrl: null,
      state: {
        status: "missing",
        text: null,
        truncated: false,
        url: null,
      },
    };
  }

  const mimeType = input.mimeType ?? "application/octet-stream";
  const objectUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));

  try {
    const textPreview = isTextMimeType(input.mimeType)
      ? decodePreviewText(bytes)
      : null;

    return {
      objectUrl,
      state: {
        byteLength: bytes.byteLength,
        pdfBytes: isPdfMimeType(input.mimeType) ? bytes : null,
        status: "ready",
        text: textPreview?.text ?? null,
        truncated: textPreview?.truncated ?? false,
        url: objectUrl,
      },
    };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

function isSameRetryablePreviewState(
  current: BlobPreviewState,
  next: BlobPreviewState,
): boolean {
  if (current.status !== next.status) {
    return false;
  }
  if (current.status === "missing") {
    return true;
  }
  return current.status === "error" && next.status === "error"
    ? current.error === next.error
    : false;
}

function revokeObjectUrl(objectUrlRef: { current: string | null }): void {
  if (objectUrlRef.current) {
    URL.revokeObjectURL(objectUrlRef.current);
    objectUrlRef.current = null;
  }
}

function startBlobPreviewRead(input: {
  blobStore: BlobStore;
  commitState: (next: BlobPreviewState) => void;
  mimeType: string | null;
  objectUrlRef: { current: string | null };
  requestId: number;
  requestIdRef: { current: number };
  storageKey: string;
}): () => void {
  let cancelled = false;
  const isCurrent = () =>
    !cancelled && input.requestIdRef.current === input.requestId;

  void readBlobPreview({
    blobStore: input.blobStore,
    mimeType: input.mimeType,
    storageKey: input.storageKey,
  })
    .then((preview) => {
      if (!isCurrent()) {
        if (preview.objectUrl) {
          URL.revokeObjectURL(preview.objectUrl);
        }
        return;
      }

      if (preview.objectUrl) {
        revokeObjectUrl(input.objectUrlRef);
        input.objectUrlRef.current = preview.objectUrl;
      }
      input.commitState(preview.state);
    })
    .catch((error: unknown) => {
      if (isCurrent()) {
        input.commitState({
          error: unknownErrorMessage(error),
          status: "error",
          text: null,
          truncated: false,
          url: null,
        });
      }
    });

  return () => {
    cancelled = true;
  };
}

function useBlobPreviewRetryEffect(input: {
  blobStore: BlobStore;
  commitState: (next: BlobPreviewState) => void;
  isPreviewAllowed: boolean;
  mimeType: string | null;
  objectUrlRef: { current: string | null };
  refreshTrigger: unknown;
  requestIdRef: { current: number };
  stateRef: { current: BlobPreviewState };
  storageKey: string | null;
}): void {
  const {
    blobStore,
    commitState,
    isPreviewAllowed,
    mimeType,
    objectUrlRef,
    refreshTrigger,
    requestIdRef,
    stateRef,
    storageKey,
  } = input;
  const lastRefreshTriggerRef = useRef<unknown>(refreshTrigger);

  // If the bytes were missing or failed to read, re-check silently on sync
  // refreshes so a blob that hydrates under the same storageKey recovers
  // without flashing "Loading..." or disturbing an already-ready preview.
  useEffect(() => {
    if (lastRefreshTriggerRef.current === refreshTrigger) {
      return;
    }
    lastRefreshTriggerRef.current = refreshTrigger;

    const currentStatus = stateRef.current.status;
    if (
      storageKey === null ||
      !isPreviewAllowed ||
      (currentStatus !== "missing" && currentStatus !== "error")
    ) {
      return;
    }

    return startBlobPreviewRead({
      blobStore,
      commitState,
      mimeType,
      objectUrlRef,
      requestId: requestIdRef.current,
      requestIdRef,
      storageKey,
    });
  }, [
    blobStore,
    commitState,
    isPreviewAllowed,
    mimeType,
    objectUrlRef,
    refreshTrigger,
    requestIdRef,
    stateRef,
    storageKey,
  ]);
}

export function useBlobPreview(params: {
  blob: BlobInfo | null;
  blobStore: BlobStore;
  refreshTrigger?: unknown;
}): BlobPreviewState {
  const { blob, blobStore, refreshTrigger } = params;
  // Derive primitive preview inputs so a refreshed BlobInfo object for the same
  // blob (for example during background sync) keeps the live preview and its
  // object URL instead of revoking, flashing "Loading...", and re-reading bytes.
  const isPreviewAllowed = blob !== null && isAutomaticBlobPreviewAllowed(blob);
  const fallbackByteLength =
    blob !== null && !isPreviewAllowed ? blob.byteLength : null;
  const mimeType = blob?.mimeType ?? null;
  const storageKey = blob?.storageKey ?? null;
  const [state, setState] = useState<BlobPreviewState>(IDLE_BLOB_PREVIEW);
  const stateRef = useRef<BlobPreviewState>(IDLE_BLOB_PREVIEW);
  const objectUrlRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);

  const commitState = useCallback((next: BlobPreviewState) => {
    if (isSameRetryablePreviewState(stateRef.current, next)) {
      return;
    }
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    revokeObjectUrl(objectUrlRef);

    if (storageKey === null) {
      if (stateRef.current.status !== "idle") {
        commitState(IDLE_BLOB_PREVIEW);
      }
      return;
    }

    if (!isPreviewAllowed) {
      const next = readyWithoutPreview(
        stateRef.current,
        fallbackByteLength ?? 0,
      );
      if (next !== stateRef.current) {
        commitState(next);
      }
      return;
    }

    commitState({
      status: "loading",
      text: null,
      truncated: false,
      url: null,
    });

    const cancelRead = startBlobPreviewRead({
      blobStore,
      commitState,
      mimeType,
      objectUrlRef,
      requestId,
      requestIdRef,
      storageKey,
    });

    return () => {
      cancelRead();
      requestIdRef.current += 1;
      revokeObjectUrl(objectUrlRef);
    };
  }, [
    blobStore,
    commitState,
    fallbackByteLength,
    isPreviewAllowed,
    mimeType,
    storageKey,
  ]);

  useBlobPreviewRetryEffect({
    blobStore,
    commitState,
    isPreviewAllowed,
    mimeType,
    objectUrlRef,
    refreshTrigger,
    requestIdRef,
    stateRef,
    storageKey,
  });

  return state;
}

// A blob's compact thumbnail: the one this device drew for it, of an image
// or a PDF's first page. Without one, a small image's own bytes stand in, and
// large, non-image, and non-browser blobs use the file-type icon instead.
export function useBlobThumbnailUrl(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
}): string | null {
  const cached = useCachedThumbnailUrl(params.blob.storageKey, "small");
  return useBlobThumbnailUrlFrom({ ...params, cached });
}

/**
 * {@link useBlobThumbnailUrl} given the cache's answer: the cached thumbnail
 * wins, nothing shows while the cache is still reading, and only once it has
 * none does a small image's own bytes stand in.
 */
export function useBlobThumbnailUrlFrom(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  cached: CachedThumbnailUrl;
}): string | null {
  const { blobStore, cached } = params;
  const { storageKey } = params.blob;
  const usesOriginal =
    cached.status === "absent" &&
    isImageDocumentAttachmentBlob(params.blob) &&
    isAutomaticBlobPreviewAllowed(params.blob);
  const mimeType = params.blob.mimeType ?? "application/octet-stream";
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!usesOriginal) {
      setUrl(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;

    void (async () => {
      try {
        const bytes = await blobStore.readBytes(storageKey);
        if (cancelled || !bytes) {
          return;
        }
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
        setUrl(objectUrl);
      } catch {
        // A thumbnail is best-effort; a failed read just falls back to the icon.
      }
    })();

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      setUrl(null);
    };
  }, [blobStore, mimeType, storageKey, usesOriginal]);

  return cached.url ?? url;
}
