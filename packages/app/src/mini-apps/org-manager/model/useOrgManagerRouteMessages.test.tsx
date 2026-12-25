import { afterEach, expect, test } from "bun:test";
import { cleanup, waitFor } from "@testing-library/react";
import { sendToOrgManager } from "../../../../test/helpers/miniAppBusWindows";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import type { OrgManagerMiniAppMessage } from "../messages";
import { useOrgManagerRouteMessages } from "./useOrgManagerRouteMessages";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

test.each<[OrgManagerMiniAppMessage, unknown[]]>([
  [
    { appId: "org-manager", groupId: "group-1", type: "open-group" },
    ["group", "group-1"],
  ],
  [
    {
      appId: "org-manager",
      containerId: "folder-1",
      subjectId: "group-1",
      subjectType: "group",
      type: "open-grant",
    },
    [
      "grant",
      { containerId: "folder-1", subjectId: "group-1", subjectType: "group" },
    ],
  ],
])("a message to Org Manager opens its page: %o", async (message, opened) => {
  const routes: unknown[] = [];
  sendToOrgManager(
    () => {
      const { openMiniApp } = useMiniAppBusActions();
      return () => openMiniApp({ appId: "org-manager", message });
    },
    () => {
      useOrgManagerRouteMessages(
        (groupId) => routes.push(["group", groupId]),
        (grant) => routes.push(["grant", grant]),
      );
      return null;
    },
  );
  await waitFor(() => expect(routes).toEqual([opened]));
});
