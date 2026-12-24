import { afterEach, expect, test } from "bun:test";
import { cleanup, waitFor } from "@testing-library/react";
import { sendToOrgManager } from "../../../../test/helpers/miniAppBusWindows";
import { useMiniAppMessage } from "../../shared/bus/bus";
import { useOpenGrantInOrgManager } from "./useOpenGrantInOrgManager";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

test("a grant that is opened from Explorer reaches Org Manager", async () => {
  const received: unknown[] = [];
  const grant = {
    containerId: "folder-1",
    subjectId: "user-bob",
    subjectType: "user",
  } as const;
  sendToOrgManager(
    () => {
      const openGrant = useOpenGrantInOrgManager();
      return () => openGrant(grant);
    },
    () => {
      useMiniAppMessage("org-manager", (message) => received.push(message));
      return null;
    },
  );
  await waitFor(() =>
    expect(received).toEqual([
      { ...grant, appId: "org-manager", type: "open-grant" },
    ]),
  );
});
