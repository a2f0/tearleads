import { waitForSinglePaneProvisioning } from "../dual-pane/dualPaneCore";
import { waitForPersonalBootstrap } from "../identity/waitForPersonalBootstrap";
import { createPersistedPaneStorage } from "../persistedPaneStorage";
import { createWasmPersistedPaneStorage } from "../wasmPersistedPaneStorage";
import {
  renderLifecyclePane,
  waitForLifecycleConnection,
} from "./paneLifecycleTestUtils";
import {
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "./paneTestUtils";

async function finishPersistedLifecyclePane<
  TStorage extends ReturnType<typeof createPersistedPaneStorage>,
>(name: string, storage: TStorage, identityCount: number) {
  const namespace = `${name}-${crypto.randomUUID()}`;
  const hostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: namespace,
  }).withOverrides(storage.hostOverrides());
  const install = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(install.pane);
  await waitForPersonalBootstrap(identityCount);
  await waitForLifecycleConnection(install.sdk(), 1, install.engineClient);
  await waitForPersistedPaneLocalIdentity(namespace);
  return { hostConfig, install, storage };
}

/**
 * Sets up a new device whose database outlives its pane on the WASM engine
 * (for tests that run SQL beside the live engine via `execEngineSql`).
 */
export function renderPersistedLifecyclePane(name: string, identityCount = 1) {
  return finishPersistedLifecyclePane(
    name,
    createWasmPersistedPaneStorage(),
    identityCount,
  );
}

/**
 * Sets up a new device whose database outlives its pane on the native engine.
 * Prefer this over {@link renderPersistedLifecyclePane} unless the test needs
 * `execEngineSql` beside a live engine or a mocked `Date.now()`.
 */
export function renderNativePersistedLifecyclePane(
  name: string,
  identityCount = 1,
) {
  return finishPersistedLifecyclePane(
    name,
    createPersistedPaneStorage(),
    identityCount,
  );
}
