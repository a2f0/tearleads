import type {
  BlobBytes,
  FileSaver,
  SaveFileRequest,
  SaveFileStreamOutcome,
  SaveFileStreamRequest,
} from "@tearleads/client-sdk";

interface BrowserFileSystemWritableStream {
  write(data: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

interface BrowserFileSystemFileHandle {
  createWritable(): Promise<BrowserFileSystemWritableStream>;
  getFile?(): Promise<{ readonly size: number }>;
  remove?(): Promise<void>;
}

type ShowSaveFilePickerFn = (options?: {
  readonly suggestedName?: string;
}) => Promise<BrowserFileSystemFileHandle>;

function isShowSaveFilePicker(value: unknown): value is ShowSaveFilePickerFn {
  return typeof value === "function";
}

function getShowSaveFilePicker(): ShowSaveFilePickerFn | null {
  const candidate: unknown = Reflect.get(globalThis, "showSaveFilePicker");
  return isShowSaveFilePicker(candidate) ? candidate : null;
}

function errorName(error: unknown): string | null {
  if (error instanceof Error) {
    return error.name;
  }
  if (typeof error === "object" && error !== null) {
    const name: unknown = Reflect.get(error, "name");
    return typeof name === "string" ? name : null;
  }
  return null;
}

function isPickerFallbackError(error: unknown): boolean {
  const name = errorName(error);
  return (
    name === "SecurityError" ||
    name === "NotAllowedError" ||
    name === "TypeError"
  );
}

function triggerBrowserBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.download = fileName;
  anchor.href = url;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Revoke on a delay so the click's download navigation keeps the URL alive.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function removeEmptyPlaceholderFileBestEffort(
  handle: BrowserFileSystemFileHandle,
): Promise<void> {
  // Picking a brand-new path can create a 0-byte placeholder before staging
  // or writing fails; remove it only when empty so an overwritten pre-existing
  // file (kept intact by writable.abort) is never deleted.
  if (
    typeof handle.getFile !== "function" ||
    typeof handle.remove !== "function"
  ) {
    return;
  }
  const file = await handle.getFile().catch(() => null);
  if (file !== null && file.size === 0) {
    await handle.remove().catch(() => undefined);
  }
}

async function writeChunksToFileHandle(
  handle: BrowserFileSystemFileHandle,
  chunks: AsyncIterable<Uint8Array<ArrayBuffer>>,
): Promise<void> {
  let writable: BrowserFileSystemWritableStream | null = null;
  try {
    writable = await handle.createWritable();
    for await (const chunk of chunks) {
      if (chunk.byteLength > 0) {
        await writable.write(chunk);
      }
    }
    await writable.close();
  } catch (writeError: unknown) {
    if (writable !== null) {
      await writable.abort(writeError).catch(() => undefined);
    }
    await removeEmptyPlaceholderFileBestEffort(handle);
    throw writeError;
  }
}

async function saveStreamViaFilePicker(
  picker: ShowSaveFilePickerFn,
  request: SaveFileStreamRequest,
): Promise<"saved" | "cancelled" | "fallback"> {
  let handle: BrowserFileSystemFileHandle;
  try {
    handle = await picker({ suggestedName: request.fileName });
  } catch (pickerError: unknown) {
    if (errorName(pickerError) === "AbortError") {
      return "cancelled";
    }
    if (isPickerFallbackError(pickerError)) {
      return "fallback";
    }
    throw pickerError;
  }

  await writeChunksToFileHandle(handle, request.chunks);
  return "saved";
}

/**
 * The default {@link FileSaver}: build an object URL for the bytes and click a
 * hidden `<a download>` — the browser's native download. The native WebView
 * shells (Capacitor, Electrobun) replace this with a platform saver injected
 * through the host config, because a WebView has no browser download
 * destination and this anchor click is a silent no-op there.
 *
 * For chunked streams (`saveFileStream`), uses `showSaveFilePicker` when
 * available so large `.tbu` backups stream straight to disk without buffering
 * in JS heap, falling back cleanly to a multi-part `Blob` (still avoiding a
 * single contiguous `Uint8Array(totalBytes)` allocation) when the picker is
 * unavailable or user activation expired.
 *
 * Touches no DOM at construction (only inside `saveFile` / `saveFileStream`),
 * so it is safe to build eagerly as the file-saver context's default value.
 */
export function createBrowserFileSaver(): FileSaver {
  return {
    saveFile(request: SaveFileRequest): Promise<void> {
      const blob = new Blob([request.data], {
        type: request.mimeType ?? "application/octet-stream",
      });
      triggerBrowserBlobDownload(blob, request.fileName);
      return Promise.resolve();
    },
    async saveFileStream(
      request: SaveFileStreamRequest,
    ): Promise<SaveFileStreamOutcome> {
      const picker = getShowSaveFilePicker();
      if (picker !== null) {
        const outcome = await saveStreamViaFilePicker(picker, request);
        if (outcome !== "fallback") {
          return outcome;
        }
      }

      const blobParts: Uint8Array<ArrayBuffer>[] = [];
      for await (const chunk of request.chunks) {
        if (chunk.byteLength > 0) {
          blobParts.push(chunk);
        }
      }
      const blob = new Blob(blobParts, {
        type: request.mimeType ?? "application/octet-stream",
      });
      triggerBrowserBlobDownload(blob, request.fileName);
      return "saved";
    },
  };
}

export function downloadBytesAsFile(
  fileSaver: FileSaver,
  input: {
    bytes: BlobBytes;
    fileName: string;
    mimeType?: string | null | undefined;
  },
): Promise<void> {
  return fileSaver.saveFile({
    data: input.bytes,
    fileName: input.fileName,
    mimeType: input.mimeType,
  });
}
