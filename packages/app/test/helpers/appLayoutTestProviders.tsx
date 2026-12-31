import {
  type NavigationMode,
  WindowingAppProvider,
} from "@tearleads/windowing";
import { type PropsWithChildren, type ReactNode, useMemo } from "react";
import { APP_KEYBOARD_SHORTCUTS } from "../../src/components/mini-app/keyboard/appKeyboardShortcuts";
import {
  LegalTermsAgreementContext,
  type LegalTermsAgreementStore,
} from "../../src/identity/onboarding/legalTermsAgreement";
import { DeveloperModeProvider } from "../../src/providers/developer-mode/DeveloperModeProvider";
import { TRAY_APPS } from "../../src/tray-apps/registry";
import { createPaneTestWindowingConfig } from "./pane/paneWindowingTestProvider";

/**
 * Mirrors production composition: Layout mounts the app's windowing config
 * (the layout, the system tray, and keyboard shortcuts) and the
 * developer-mode provider above every Pane, so a pane rendered on its own
 * shows the same tray apps and developer mode, in the layout the test names.
 *
 * `legalTermsAgreement` stands in for the page's agreement, which the suite
 * has already given (see happydom.ts), so a test can start before it.
 */
export function AppLayoutTestProviders({
  children,
  legalTermsAgreement,
  navigationMode = "windowed",
}: PropsWithChildren<{
  readonly legalTermsAgreement?: LegalTermsAgreementStore | undefined;
  readonly navigationMode?: NavigationMode | undefined;
}>) {
  const config = useMemo(
    () =>
      createPaneTestWindowingConfig(navigationMode, {
        keyboardShortcuts: APP_KEYBOARD_SHORTCUTS,
        tray: { definition: TRAY_APPS, storageKey: "test.tray.disabled" },
      }),
    [navigationMode],
  );
  let tree: ReactNode = (
    <DeveloperModeProvider>{children}</DeveloperModeProvider>
  );
  if (legalTermsAgreement) {
    tree = (
      <LegalTermsAgreementContext.Provider value={legalTermsAgreement}>
        {tree}
      </LegalTermsAgreementContext.Provider>
    );
  }
  return <WindowingAppProvider config={config}>{tree}</WindowingAppProvider>;
}
