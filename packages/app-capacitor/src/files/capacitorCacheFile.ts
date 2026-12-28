import { Directory, Filesystem } from "@capacitor/filesystem";
import { bytesToBase64 } from "@tearleads/encoding";

interface CacheFileRequest {
  data: Uint8Array<ArrayBuffer>;
  fileName: string;
}

interface CacheFileStreamRequest {
  readonly chunks: AsyncIterable<Uint8Array<ArrayBuffer>>;
  readonly fileName: string;
}

function sanitizeCacheFileName(fileName: string): string {
  const flattened = fileName.trim().replace(/[/\\]+/gu, "_");
  if (flattened.length === 0 || flattened === "." || flattened === "..") {
    return "download";
  }
  return flattened;
}

export async function writeCacheFile(
  request: CacheFileRequest,
  prefix = "",
): Promise<{ path: string; uri: string }> {
  const path = `${prefix}${sanitizeCacheFileName(request.fileName)}`;
  const { uri } = await Filesystem.writeFile({
    data: bytesToBase64(request.data),
    directory: Directory.Cache,
    path,
    recursive: true,
  });
  return { path, uri };
}

/**
 * Stages a chunked file stream into the native cache directory one chunk at a
 * time (`Filesystem.writeFile` for the first chunk, `Filesystem.appendFile`
 * for every subsequent chunk) so large backups never allocate a contiguous
 * full-archive `Uint8Array` or base64 string in WebView memory. Removes any
 * partial cache file if streaming or disk writes fail mid-stream.
 */
export async function writeCacheFileStream(
  request: CacheFileStreamRequest,
  prefix = "",
): Promise<{ path: string; uri: string }> {
  const path = `${prefix}${sanitizeCacheFileName(request.fileName)}`;
  let uri = "";
  let created = false;
  let attemptedWrite = false;
  try {
    for await (const chunk of request.chunks) {
      if (chunk.byteLength === 0) {
        continue;
      }
      if (!created) {
        attemptedWrite = true;
        const written = await Filesystem.writeFile({
          data: bytesToBase64(chunk),
          directory: Directory.Cache,
          path,
          recursive: true,
        });
        uri = written.uri;
        created = true;
      } else {
        await Filesystem.appendFile({
          data: bytesToBase64(chunk),
          directory: Directory.Cache,
          path,
        });
      }
    }
    if (!created) {
      attemptedWrite = true;
      const written = await Filesystem.writeFile({
        data: "",
        directory: Directory.Cache,
        path,
        recursive: true,
      });
      uri = written.uri;
      created = true;
    }
    return { path, uri };
  } catch (error) {
    if (attemptedWrite) {
      await deleteCacheFile(path).catch(() => undefined);
    }
    throw error;
  }
}

export function deleteCacheFile(path: string): Promise<void> {
  return Filesystem.deleteFile({ directory: Directory.Cache, path });
}

async function deleteFilesWithPrefix(
  directory: Directory,
  prefix: string,
): Promise<void> {
  const { files } = await Filesystem.readdir({ directory, path: "" });
  await Promise.all(
    files
      .filter((file) => file.type === "file" && file.name.startsWith(prefix))
      .map((file) => Filesystem.deleteFile({ directory, path: file.name })),
  );
}

export function deleteCacheFilesWithPrefix(prefix: string): Promise<void> {
  return deleteFilesWithPrefix(Directory.Cache, prefix);
}

/**
 * Device reset: removes every file the app staged outside WebView storage,
 * meaning the share and preview copies in the cache directory and the camera
 * captures the scanner reads from the temporary directory. Android keeps both
 * in its cache directory, so the passes run in turn rather than racing to
 * delete the same files. Directories are left alone: the WebView keeps its own
 * caches there.
 */
export async function deleteStagedNativeFiles(): Promise<void> {
  await deleteFilesWithPrefix(Directory.Cache, "");
  await deleteFilesWithPrefix(Directory.Temporary, "");
}
