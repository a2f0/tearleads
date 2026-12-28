import type {
  FileSaver,
  SaveFileRequest,
  SaveFileStreamOutcome,
  SaveFileStreamRequest,
} from "@tearleads/client-sdk";
import {
  ELECTROBUN_FILE_NAME_HEADER,
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER,
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS,
  ELECTROBUN_SAVE_FILE_PATH,
} from "../saveFileBridge";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function parseStreamId(response: unknown): string {
  if (typeof response !== "object" || response === null) {
    throw new Error("Electrobun save-file stream returned invalid response.");
  }
  const streamId = Reflect.get(response, "streamId");
  if (typeof streamId !== "string" || streamId.length === 0) {
    throw new Error("Electrobun save-file stream returned missing streamId.");
  }
  return streamId;
}

// Electrobun's renderer is a WKWebView/CEF shell with no browser download
// destination, so the shared app's anchor saver is a silent no-op. Small files
// post directly to ELECTROBUN_SAVE_FILE_PATH; chunked streams (such as `.tbu`
// local backups) stream incrementally through the authenticated native bridge
// into a `.part` file in ~/Downloads before an atomic commit + reveal.
export function createElectrobunFileSaver(
  nativeBridgeClient?: ElectrobunNativeBridgeClient,
): FileSaver {
  const saveFile = async (request: SaveFileRequest): Promise<void> => {
    const response = await fetch(ELECTROBUN_SAVE_FILE_PATH, {
      body: request.data,
      headers: {
        "content-type": request.mimeType || "application/octet-stream",
        [ELECTROBUN_FILE_NAME_HEADER]: encodeURIComponent(request.fileName),
      },
      method: "POST",
    });
    if (!response.ok) {
      throw new Error(
        `Failed to save file (${response.status} ${response.statusText}).`,
      );
    }
  };

  if (!nativeBridgeClient) {
    return { saveFile };
  }

  return {
    saveFile,
    async saveFileStream(
      request: SaveFileStreamRequest,
    ): Promise<SaveFileStreamOutcome> {
      const started = await nativeBridgeClient.postJson(
        ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin,
        { fileName: request.fileName },
      );
      const streamId = parseStreamId(started);
      try {
        for await (const chunk of request.chunks) {
          if (chunk.byteLength === 0) {
            continue;
          }
          await nativeBridgeClient.postBinary(
            ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.chunk,
            chunk,
            { [ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER]: streamId },
          );
        }
        await nativeBridgeClient.postJson(
          ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.finish,
          { streamId },
        );
        return "saved";
      } catch (error) {
        await nativeBridgeClient
          .postJsonNoContent(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.abort, {
            streamId,
          })
          .catch(() => undefined);
        throw error;
      }
    },
  };
}
