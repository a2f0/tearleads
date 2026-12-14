import {
  createMemoryBlobStore,
  type LocalKeyring,
} from "@tearleads/client-sdk";
import {
  type CreateSQLiteRuntimeOptions,
  createSQLiteRuntime,
} from "@tearleads/client-sdk/sqlite";
import type { AppDiagnostics } from "../../src/host/AppDiagnostics";
import type { AppHostConfig } from "../../src/host/AppHostConfig";
import { createInMemoryEngineClientFactory } from "./inMemoryEngineClientFactory";
import { resolveTestHostProfile } from "./manualIdentityProfile";
import { MockMessageChannel, MockWorker } from "./mockWorker";
import { wsUrl } from "./msw/server";
import { createSharedMemoryLocalKeyringFactory } from "./sharedMemoryLocalKeyring";
import { createHostConfigForTest } from "./testHostConfig";

const testMessageChannelConstructor =
  MockMessageChannel as unknown as NonNullable<
    CreateSQLiteRuntimeOptions["messageChannelConstructor"]
  >;

interface CreateTestHostConfigOptions {
  readonly autoProvisionIdentity?: boolean | undefined;
  readonly createLocalKeyring?: (() => LocalKeyring) | null | undefined;
  readonly diagnostics?: AppDiagnostics | undefined;
  readonly localIdentityNamespace?: string | undefined;
  readonly profile?: AppHostConfig["profile"] | undefined;
  /** With `autoProvisionIdentity`, ask the first-launch name prompt. */
  readonly promptAccountName?: boolean | undefined;
  readonly reuseDatabaseWorker?: boolean | undefined;
  readonly workerConstructor?: CreateSQLiteRuntimeOptions["workerConstructor"];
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
    wsUrl,
  });
  return createHostConfigForTest({
    allowLocalSeeding: resolvedProfile.features.manualSeeding,
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: engineFactory.createEngineClient,
    createLocalKeyring,
    diagnostics: options.diagnostics,
    createSQLiteRuntime: () =>
      createSQLiteRuntime({
        ...(options.reuseDatabaseWorker
          ? { messageChannelConstructor: testMessageChannelConstructor }
          : {}),
        workerConstructor: options.workerConstructor ?? MockWorker,
      }),
    deleteEngineDatabase: engineFactory.deleteEngineDatabase,
    disableLocalIdentityPersistence:
      options.localIdentityNamespace === undefined,
    localIdentityNamespace: options.localIdentityNamespace,
    profile: resolvedProfile,
    reuseDatabaseWorker: options.reuseDatabaseWorker,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl,
  });
}
