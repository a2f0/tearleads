import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import { PdfPreviewEventKind, PdfPreviewStatus } from "@tearleads/core";

/**
 * The automatic PDF preview's load, keyed by the attachment's storage key and
 * tagged with the effect run that started it.
 *
 * - `idle`: no PDF to preview.
 * - `loading`: reading the PDF's local bytes.
 * - `loaded`: bytes ready; `openError` holds a failed "open in another app".
 * - `failed`: the bytes could not be read (missing, oversized, or an error).
 *
 * Replaces separate `loaded` and `failure` records, where a failed external
 * open of one PDF could overwrite the load failure of the PDF that replaced
 * it, leaving that one reported as loading forever.
 */
type PdfPreviewState =
  | { readonly status: "idle" }
  | {
      readonly run: number;
      readonly status: "loading";
      readonly storageKey: string;
    }
  | {
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly openError: string | null;
      readonly run: number;
      readonly status: "loaded";
      readonly storageKey: string;
    }
  | {
      readonly message: string;
      readonly run: number;
      readonly status: "failed";
      readonly storageKey: string;
    };

type PdfPreviewEvent =
  | { readonly type: "cleared" }
  | {
      readonly run: number;
      readonly storageKey: string;
      readonly type: "load-started";
    }
  | {
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly run: number;
      readonly type: "bytes-loaded";
    }
  | {
      readonly message: string;
      readonly run: number;
      readonly type: "load-failed";
    }
  | { readonly run: number; readonly type: "open-started" }
  | {
      readonly message: string;
      readonly run: number;
      readonly type: "open-failed";
    };

export const IDLE_PDF_PREVIEW: PdfPreviewState = { status: "idle" };

function encodePdfState(state: PdfPreviewState): {
  currentMessage: string;
  currentOpenError: string | undefined;
  currentRun: number;
  currentStorageKey: string;
  status: PdfPreviewStatus;
} {
  switch (state.status) {
    case "idle":
      return {
        currentMessage: "",
        currentOpenError: undefined,
        currentRun: 0,
        currentStorageKey: "",
        status: PdfPreviewStatus.IDLE,
      };
    case "loading":
      return {
        currentMessage: "",
        currentOpenError: undefined,
        currentRun: state.run,
        currentStorageKey: state.storageKey,
        status: PdfPreviewStatus.LOADING,
      };
    case "loaded":
      return {
        currentMessage: "",
        currentOpenError: state.openError ?? undefined,
        currentRun: state.run,
        currentStorageKey: state.storageKey,
        status: PdfPreviewStatus.LOADED,
      };
    case "failed":
      return {
        currentMessage: state.message,
        currentOpenError: undefined,
        currentRun: state.run,
        currentStorageKey: state.storageKey,
        status: PdfPreviewStatus.FAILED,
      };
    default:
      return assertNever(state);
  }
}

function encodePdfEvent(event: PdfPreviewEvent): {
  eventKind: PdfPreviewEventKind;
  eventMessage: string;
  eventRun: number;
  eventStorageKey: string;
} {
  switch (event.type) {
    case "cleared":
      return {
        eventKind: PdfPreviewEventKind.CLEARED,
        eventMessage: "",
        eventRun: 0,
        eventStorageKey: "",
      };
    case "load-started":
      return {
        eventKind: PdfPreviewEventKind.LOAD_STARTED,
        eventMessage: "",
        eventRun: event.run,
        eventStorageKey: event.storageKey,
      };
    case "bytes-loaded":
      return {
        eventKind: PdfPreviewEventKind.BYTES_LOADED,
        eventMessage: "",
        eventRun: event.run,
        eventStorageKey: "",
      };
    case "load-failed":
      return {
        eventKind: PdfPreviewEventKind.LOAD_FAILED,
        eventMessage: event.message,
        eventRun: event.run,
        eventStorageKey: "",
      };
    case "open-started":
      return {
        eventKind: PdfPreviewEventKind.OPEN_STARTED,
        eventMessage: "",
        eventRun: event.run,
        eventStorageKey: "",
      };
    case "open-failed":
      return {
        eventKind: PdfPreviewEventKind.OPEN_FAILED,
        eventMessage: event.message,
        eventRun: event.run,
        eventStorageKey: "",
      };
    default:
      return assertNever(event);
  }
}

function resolveLoadedBytes(
  state: PdfPreviewState,
  event: PdfPreviewEvent,
  useEventBytes: boolean,
): Uint8Array<ArrayBuffer> {
  if (useEventBytes && event.type === "bytes-loaded") {
    return event.bytes;
  }
  if (state.status === "loaded") {
    return state.bytes;
  }
  throw new Error("PDF preview transitioned to loaded without bytes");
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events so React skips the re-render. Only the current run may
 * finish a load or report an external open.
 *
 * | state \ event | cleared | load-started | bytes-loaded (run) | load-failed (run) | open-started (run) | open-failed (run) |
 * | ------------- | ------- | ------------ | ------------------ | ----------------- | ------------------ | ----------------- |
 * | idle          | (same)  | loading      | (same)             | (same)            | (same)             | (same)            |
 * | loading       | idle    | loading      | loaded             | failed            | (same)             | (same)            |
 * | loaded        | idle    | loading      | (same)             | (same)            | openError cleared  | openError set     |
 * | failed        | idle    | loading      | (same)             | (same)            | (same)             | (same)            |
 */
export function transitionPdfPreview(
  state: PdfPreviewState,
  event: PdfPreviewEvent,
): PdfPreviewState {
  const response = getRustDocumentProjectorClient().transitionPdfPreview({
    ...encodePdfState(state),
    ...encodePdfEvent(event),
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case PdfPreviewStatus.IDLE:
      return IDLE_PDF_PREVIEW;
    case PdfPreviewStatus.LOADING:
      return {
        run: response.run,
        status: "loading",
        storageKey: response.storageKey,
      };
    case PdfPreviewStatus.LOADED:
      return {
        bytes: resolveLoadedBytes(state, event, response.useEventBytes),
        openError: response.openError ?? null,
        run: response.run,
        status: "loaded",
        storageKey: response.storageKey,
      };
    case PdfPreviewStatus.FAILED:
      return {
        message: response.message,
        run: response.run,
        status: "failed",
        storageKey: response.storageKey,
      };
    default:
      throw new Error(`Unexpected PDF preview status: ${response.status}`);
  }
}

interface PdfPreviewView {
  readonly bytes: Uint8Array<ArrayBuffer> | null;
  readonly error: string | null;
  readonly loading: boolean;
  /** The run whose bytes are shown, which an external open reports against. */
  readonly loadedRun: number | null;
}

/**
 * What to show for the PDF stored at `storageKey`. Until the load effect has
 * started for a new key, the previous key's state reads as loading.
 */
export function viewPdfPreview(
  state: PdfPreviewState,
  storageKey: string | undefined,
): PdfPreviewView {
  if (!storageKey) {
    return { bytes: null, error: null, loading: false, loadedRun: null };
  }
  if (state.status === "idle" || state.storageKey !== storageKey) {
    return { bytes: null, error: null, loading: true, loadedRun: null };
  }
  switch (state.status) {
    case "loading":
      return { bytes: null, error: null, loading: true, loadedRun: null };
    case "loaded":
      return {
        bytes: state.bytes,
        error: state.openError,
        loading: false,
        loadedRun: state.run,
      };
    case "failed":
      return {
        bytes: null,
        error: state.message,
        loading: false,
        loadedRun: null,
      };
    default:
      return assertNever(state);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled PDF preview value: ${JSON.stringify(value)}`);
}
