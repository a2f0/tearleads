import type { OpenMiniAppRequest } from "../../types";

/**
 * Builds the mini-app bus request that opens Explorer directly to a folder and
 * focuses its contents list, in both windowed and routed layouts.
 */
export function createOpenExplorerFolderRequest(
  containerId: string,
): OpenMiniAppRequest {
  return {
    appId: "explorer",
    message: {
      appId: "explorer",
      containerId,
      type: "focus-container-contents",
    },
    pathSegments: ["items", containerId],
  };
}
