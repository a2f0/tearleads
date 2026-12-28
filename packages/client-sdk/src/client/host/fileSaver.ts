/**
 * Platform capability for the app's "download" action — handing a file's bytes
 * to wherever the running platform surfaces saved files.
 *
 * The web shell has a browser download destination, so its default
 * implementation clicks a hidden `<a download>` pointed at an object URL. The
 * native WebView shells do NOT: a Capacitor WKWebView / Android System WebView
 * and Electrobun's desktop WKWebView both treat that anchor click as a silent
 * no-op, which is why downloads appear "broken" there. Each of those shells
 * injects its own {@link FileSaver} — Capacitor writes the bytes and opens the
 * native share sheet; Electrobun writes to the user's Downloads folder — so the
 * shared app can trigger a download without assuming the browser anchor works.
 *
 * The interface lives here (React-free, like the other capability contracts) so
 * `AppHostConfig` can carry a factory for it and every shell can implement it;
 * the default browser implementation lives in the app package next to the DOM
 * code it depends on.
 */

/** A file the user asked to save, plus the metadata a platform needs for it. */
export interface SaveFileRequest {
  /** Suggested file name including its extension, e.g. `"backup.json"`. */
  readonly fileName: string;
  /**
   * The file's bytes. Backed by a plain `ArrayBuffer` (not a `SharedArrayBuffer`)
   * so the bytes can go straight into a `Blob` / `fetch` body / native write —
   * the same shape as the SDK's {@link BlobBytes}.
   */
  readonly data: Uint8Array<ArrayBuffer>;
  /**
   * MIME type. Platforms that need one (the web anchor's blob, the share sheet)
   * fall back to `application/octet-stream` when it is absent.
   */
  readonly mimeType?: string | null | undefined;
}

/**
 * A file the user asked to save whose bytes arrive as sequential chunks, so
 * platforms can stream them to disk or a chunked sink without buffering a
 * single contiguous `Uint8Array` of the full archive in JS heap memory.
 */
export interface SaveFileStreamRequest {
  /** Suggested file name including its extension, e.g. `"tearleads-backup.tbu"`. */
  readonly fileName: string;
  /**
   * MIME type. Platforms that need one fall back to `application/octet-stream`
   * when it is absent.
   */
  readonly mimeType?: string | null | undefined;
  /**
   * Total byte length when known ahead of time (for example from a backup
   * export session). Consumers may use it for progress or pre-sizing, and must
   * still handle streams where it is omitted.
   */
  readonly totalBytes?: number | undefined;
  /**
   * Ordered chunks making up the file. Consumers iterate once; stopping early
   * (for example when a user dismisses a save dialog) closes the async iterator
   * so the producer can release staged resources.
   */
  readonly chunks: AsyncIterable<Uint8Array<ArrayBuffer>>;
}

/**
 * Outcome of a streaming save call: `"saved"` once the platform took ownership
 * of the bytes, or `"cancelled"` when the user dismissed a save/share sheet.
 */
export type SaveFileStreamOutcome = "saved" | "cancelled";

export interface FileSaver {
  /**
   * Saves the file. Resolves once the platform has taken ownership of the bytes
   * (download started, file written, share sheet completed). A user dismissing
   * a native save/share sheet is treated as a normal no-op — it resolves rather
   * than rejecting — so callers need not distinguish cancellation from success.
   * Rejects only on a genuine failure to write or hand off the file.
   */
  saveFile(request: SaveFileRequest): Promise<void>;
  /**
   * Optional streaming save path for large files such as `.tbu` local backups.
   * Platforms implementing it should acquire any user-gesture-gated destination
   * (for example `showSaveFilePicker`) before reading the first chunk from
   * `request.chunks`, so slow producers do not lose transient user activation
   * and cancelling the dialog avoids unnecessary staging. Returns `"saved"` or
   * `"cancelled"`; rejects only on a genuine failure.
   */
  saveFileStream?(
    request: SaveFileStreamRequest,
  ): Promise<SaveFileStreamOutcome>;
}

/**
 * Hands a chunked file stream to `fileSaver`, using {@link FileSaver.saveFileStream}
 * when the platform implements it and falling back to collecting the chunks
 * into a single `Uint8Array` for {@link FileSaver.saveFile} otherwise.
 */
export async function saveFileStreamToSaver(
  fileSaver: FileSaver,
  request: SaveFileStreamRequest,
): Promise<SaveFileStreamOutcome> {
  if (typeof fileSaver.saveFileStream === "function") {
    return fileSaver.saveFileStream(request);
  }

  const parts: Uint8Array<ArrayBuffer>[] = [];
  let totalLength = 0;
  for await (const chunk of request.chunks) {
    if (chunk.byteLength === 0) continue;
    parts.push(chunk);
    totalLength += chunk.byteLength;
  }

  const data = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.byteLength;
  }

  await fileSaver.saveFile({
    data,
    fileName: request.fileName,
    mimeType: request.mimeType,
  });
  return "saved";
}
