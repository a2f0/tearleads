import { type PropsWithChildren, useState } from "react";
import { AppHostConfigProvider } from "../../src/providers/host/AppHostConfigProvider";
import { createTestAppHostConfig } from "./appTestHostConfig";

/**
 * Provides a web host config to code that requires one, such as device
 * descriptor detection, for tests that render it outside the app runtime. The
 * config is made once per mount, so a `rerender` keeps the same context value.
 */
export function AppHostConfigTestWrapper({ children }: PropsWithChildren) {
  const [hostConfig] = useState(createTestAppHostConfig);
  return (
    <AppHostConfigProvider value={hostConfig}>{children}</AppHostConfigProvider>
  );
}
