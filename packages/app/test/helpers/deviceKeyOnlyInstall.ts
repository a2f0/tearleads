import { expect } from "bun:test";
import { act, waitFor } from "@testing-library/react";
import type { AppHostConfig } from "../../src/host/AppHostConfig";
import { LocalIdentityRepository } from "../../src/providers/identity/localIdentityRegistry";
import { localIdentityScope } from "../../src/providers/local-keyring/localKeyringScopes";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
} from "./paneLifecycleTestUtils";
import {
  type createSharedMemoryLocalKeyringFactory,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "./paneTestUtils";

/**
 * A device that signed in, enrolled its device key, and then holds what a
 * paired device does: the account's public root keys and that device key,
 * with no root signing key in memory or in its stored identity.
 */
export async function createDeviceKeyOnlyInstall(
  hostConfig: AppHostConfig,
  namespace: string,
  createLocalKeyring: ReturnType<typeof createSharedMemoryLocalKeyringFactory>,
) {
  const first = renderLifecyclePane(hostConfig);
  await waitFor(() => expect(first.sdk().session.isAuthenticated).toBe(true), {
    timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  });
  await waitForPersistedPaneLocalIdentity(namespace);
  await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
  const userId = first.sdk().session.userId;
  const signingFingerprint = first.sdk().identity.signingFingerprint;
  await act(async () => {
    await first.sdk().identity.discardRootSecrets();
  });
  const paneNamespace = `${namespace}.left`;
  await new LocalIdentityRepository({
    keyring: createLocalKeyring(),
    scope: localIdentityScope(paneNamespace),
    storage: globalThis.localStorage,
    storageKey: `tearleads.local-identity-registry:${paneNamespace}`,
  }).upsert(await first.sdk().identity.exportKeyPackage());
  await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
  await unmountLifecyclePane(first);
  return { signingFingerprint, userId };
}
