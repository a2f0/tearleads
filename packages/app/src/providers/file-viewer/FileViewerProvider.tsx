import {
  createContext,
  type PropsWithChildren,
  useContext,
  useRef,
} from "react";
import type { FileViewer } from "../../host/FileViewer";
import { useOptionalAppCapabilities } from "../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";

const UNSET_FILE_VIEWER = Symbol("unset-file-viewer");

const FileViewerContext = createContext<
  FileViewer | null | typeof UNSET_FILE_VIEWER
>(UNSET_FILE_VIEWER);

/** Standalone provider kept for focused unit tests mounting `FileViewer` directly. */
export function FileViewerProvider({ children }: PropsWithChildren) {
  const { createFileViewer } = useAppHostConfig();
  const initializedRef = useRef(false);
  const viewerRef = useRef<FileViewer | null>(null);
  if (!initializedRef.current) {
    viewerRef.current = createFileViewer?.() ?? null;
    initializedRef.current = true;
  }

  return (
    <FileViewerContext.Provider value={viewerRef.current}>
      {children}
    </FileViewerContext.Provider>
  );
}

/** Returns the app runtime's shared optional native viewer. */
export function useFileViewer(): FileViewer | null {
  const standalone = useContext(FileViewerContext);
  const capabilities = useOptionalAppCapabilities();
  if (standalone !== UNSET_FILE_VIEWER) {
    return standalone;
  }
  return capabilities?.fileViewer ?? null;
}
