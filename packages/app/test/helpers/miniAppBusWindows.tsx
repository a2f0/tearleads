import {
  MiniAppWindow,
  useWindowStateData,
  WindowStateProvider,
} from "@tearleads/windowing";
import { fireEvent, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { MiniAppBusProvider } from "../../src/mini-apps/shared/bus/bus";
import { AppNavigationTestProvider } from "./appNavigationTestProvider";
import { createMiniApps } from "./miniAppBusFixtures";

function OpenWindows() {
  const { windows } = useWindowStateData();
  return windows.map((entry) => (
    <MiniAppWindow key={entry.id} windowId={entry.id} />
  ));
}

/**
 * Presses a button that calls what `useSend` returns, with `OrgManager` standing in for
 * the app that the message opens.
 */
export function sendToOrgManager(
  useSend: () => () => void,
  OrgManager: ComponentType,
) {
  function SendButton() {
    return (
      <button type="button" onClick={useSend()}>
        Send
      </button>
    );
  }
  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="windowed"
        launcher={{ apps: createMiniApps(OrgManager) }}
      >
        <MiniAppBusProvider>
          <SendButton />
          <OpenWindows />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: "Send" }));
}
