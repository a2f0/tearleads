import type { FileSaver } from "@tearleads/client-sdk";
import { createBrowserFileSaver } from "../../utils/downloadFile";
import { useOptionalStaticAppCapabilities } from "../host/AppCapabilitiesProvider";

// Default to the browser saver so any component (and its tests) can call
// useFileSaver() without a provider mounted; AppCapabilitiesProvider overrides
// it with the platform saver from the host config. Built eagerly here because
// createBrowserFileSaver() touches no DOM until saveFile() runs.
const DEFAULT_BROWSER_FILE_SAVER: FileSaver = createBrowserFileSaver();

/**
 * Returns the platform's {@link FileSaver} (the download action) from
 * `AppCapabilitiesProvider`, falling back to the browser saver when called
 * outside an app runtime.
 */
export function useFileSaver(): FileSaver {
  return (
    useOptionalStaticAppCapabilities()?.fileSaver ?? DEFAULT_BROWSER_FILE_SAVER
  );
}
