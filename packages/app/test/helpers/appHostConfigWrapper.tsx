import type { PropsWithChildren } from "react";
import { AppHostConfigProvider } from "../../src/providers/host/AppHostConfigProvider";
import { createTestAppHostConfig } from "./appTestHostConfig";

/**
 * Provides a web host config to code that requires one, such as device
 * descriptor detection, for tests that render it outside the app runtime.
 */
export function AppHostConfigTestWrapper({ children }: PropsWithChildren) {
  return (
    <AppHostConfigProvider value={createTestAppHostConfig()}>
      {children}
    </AppHostConfigProvider>
  );
}
