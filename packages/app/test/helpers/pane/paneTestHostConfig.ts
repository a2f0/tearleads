import {
  createMemoryBlobStore,
  type LocalKeyring,
} from "@tearleads/client-sdk";
import type { AppDiagnostics } from "../../../src/host/AppDiagnostics";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { resolveTestHostProfile } from "../identity/manualIdentityProfile";
import { createSharedMemoryLocalKeyringFactory } from "../identity/sharedMemoryLocalKeyring";
import { createInMemoryEngineClientFactory } from "../inMemoryEngineClientFactory";
import { wsUrl } from "../msw/server";
import { createHostConfigForTest } from "../testHostConfig";

interface CreateTestHostConfigOptions {
  readonly autoProvisionIdentity?: boolean | undefined;
  readonly createLocalKeyring?: (() => LocalKeyring) | null | undefined;
  readonly diagnostics?: AppDiagnostics | undefined;
  readonly localIdentityNamespace?: string | undefined;
  readonly profile?: AppHostConfig["profile"] | undefined;
  /** With `autoProvisionIdentity`, ask the first-launch name prompt. */
  readonly promptAccountName?: boolean | undefined;
  /**
   * Keep each engine vault in a file, for a test that closes a vault's engine
   * and opens the vault again. Defaults to `true` when `localIdentityNamespace`
   * is set; pass `false` to override that default when a test never reopens a
   * closed vault.
   */
  readonly reopenableEngineVaults?: boolean | undefined;
  readonly showTestSystemWarning?: boolean | undefined;
}

export function createTestHostConfig(
  options: CreateTestHostConfigOptions = {},
): AppHostConfig {
  const createLocalKeyring =
    options.createLocalKeyring === null
      ? undefined
      : (options.createLocalKeyring ?? createSharedMemoryLocalKeyringFactory());
  const resolvedProfile = resolveTestHostProfile(options);
  const engineFactory = createInMemoryEngineClientFactory({
    allowLocalSeeding: resolvedProfile.features.manualSeeding,
    namespace: options.localIdentityNamespace,
    reopenable: options.reopenableEngineVaults,
    wsUrl,
  });
  return createHostConfigForTest({
    allowLocalSeeding: resolvedProfile.features.manualSeeding,
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: engineFactory.createEngineClient,
    createLocalKeyring,
    diagnostics: options.diagnostics,
    deleteEngineDatabase: engineFactory.deleteEngineDatabase,
    disableLocalIdentityPersistence:
      options.localIdentityNamespace === undefined,
    localIdentityNamespace: options.localIdentityNamespace,
    profile: resolvedProfile,
    showTestSystemWarning: options.showTestSystemWarning,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl,
  });
}
