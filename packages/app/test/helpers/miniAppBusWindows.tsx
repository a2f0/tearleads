import {
  MiniAppWindow,
  useWindowStateData,
  WindowStateProvider,
} from "@tearleads/windowing";
import { fireEvent, render } from "@testing-library/react";
import type { ComponentType, PropsWithChildren } from "react";
import { MiniAppBusProvider } from "../../src/mini-apps/shared/bus/bus";
import type { MiniAppDefinition, MiniAppId } from "../../src/mini-apps/types";
import { AppNavigationTestProvider } from "./appNavigationTestProvider";
import { createMiniApps } from "./miniAppBusFixtures";

function OpenWindows() {
  const { windows } = useWindowStateData();
  return windows.map((entry) => (
    <MiniAppWindow key={entry.id} windowId={entry.id} />
  ));
}

/** A desktop where `children` can message `apps`, each opened in a window. */
export function MiniAppBusDesktop({
  apps,
  children,
}: PropsWithChildren<{
  apps: Readonly<Record<MiniAppId, MiniAppDefinition>>;
}>) {
  return (
    <WindowStateProvider>
      <AppNavigationTestProvider mode="windowed" launcher={{ apps }}>
        <MiniAppBusProvider>
          {children}
          <OpenWindows />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>
  );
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
    <MiniAppBusDesktop apps={createMiniApps(OrgManager)}>
      <SendButton />
    </MiniAppBusDesktop>,
  );
  fireEvent.click(view.getByRole("button", { name: "Send" }));
}
