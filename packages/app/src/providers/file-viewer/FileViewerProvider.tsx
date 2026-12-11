import { createContext, type PropsWithChildren, useContext } from "react";
import type { FileViewer } from "../../host/FileViewer";
import {
  useOncePerMount,
  useOptionalStaticAppCapabilities,
} from "../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";

const UNSET_FILE_VIEWER = Symbol("unset-file-viewer");

const FileViewerContext = createContext<
  FileViewer | null | typeof UNSET_FILE_VIEWER
>(UNSET_FILE_VIEWER);

/** Standalone provider kept for focused unit tests mounting `FileViewer` directly. */
export function FileViewerProvider({ children }: PropsWithChildren) {
  const { createFileViewer } = useAppHostConfig();
  const viewer = useOncePerMount<FileViewer | null>(
    () => createFileViewer?.() ?? null,
  );

  return (
    <FileViewerContext.Provider value={viewer}>
      {children}
    </FileViewerContext.Provider>
  );
}

/** Returns the app runtime's shared optional native viewer. */
export function useFileViewer(): FileViewer | null {
  const standalone = useContext(FileViewerContext);
  const capabilities = useOptionalStaticAppCapabilities();
  if (standalone !== UNSET_FILE_VIEWER) {
    return standalone;
  }
  return capabilities?.fileViewer ?? null;
}
