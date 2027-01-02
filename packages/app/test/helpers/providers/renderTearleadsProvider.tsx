import type { Tearleads } from "@tearleads/client-sdk";
import { render } from "@testing-library/react";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../../src/providers/local-keyring/LocalKeyringLockProvider";
import {
  LogProvider,
  useLogEntries,
} from "../../../src/providers/logging/LogProvider";
import {
  TearleadsProvider,
  useTearleads,
} from "../../../src/providers/sdk/TearleadsProvider";
import { SyncModeProvider } from "../../../src/providers/sync-mode/SyncModeProvider";
import { createHostConfigForTest } from "../testHostConfig";

type HostOptions = Parameters<typeof createHostConfigForTest>[0];

/** Mounts the SDK's provider and little else, on a host with these options. */
export function renderTearleadsProvider(host: Partial<HostOptions> = {}) {
  let logged: readonly string[] = [];
  let mounted: Tearleads | undefined;
  function LogProbe() {
    logged = useLogEntries().map((entry) => entry.message);
    return null;
  }
  function TearleadsProbe() {
    mounted = useTearleads();
    return null;
  }
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://api.example.test",
    wsUrl: "ws://events.example.test",
    ...host,
  });
  const { unmount } = render(
    <AppHostConfigProvider value={hostConfig}>
      <LocalKeyringLockProvider>
        <LogProvider>
          <LogProbe />
          <SyncModeProvider>
            <TearleadsProvider>
              <TearleadsProbe />
            </TearleadsProvider>
          </SyncModeProvider>
        </LogProvider>
      </LocalKeyringLockProvider>
    </AppHostConfigProvider>,
  );
  if (!mounted) throw new Error("Expected the SDK to be there at once.");
  return { logged: () => logged, tearleads: mounted, unmount };
}
