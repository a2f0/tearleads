import { waitForSinglePaneProvisioning } from "./dual-pane/dualPaneCore";
import {
  renderLifecyclePane,
  waitForLifecycleConnection,
} from "./paneLifecycleTestUtils";
import {
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "./paneTestUtils";
import { waitForPersonalBootstrap } from "./waitForPersonalBootstrap";
import { createWasmPersistedPaneStorage } from "./wasmPersistedPaneStorage";

/**
 * Sets up a new device whose database outlives its pane. Render `hostConfig`
 * again after unmounting `install` to start the same device once more.
 * `identityCount` is the number of identities set up by then, with this one.
 */
export async function renderPersistedLifecyclePane(
  name: string,
  identityCount = 1,
) {
  const storage = createWasmPersistedPaneStorage();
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
