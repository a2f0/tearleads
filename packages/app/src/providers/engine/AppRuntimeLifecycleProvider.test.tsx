import { afterEach, expect, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
  type EngineSliceId,
  type EngineSliceView,
  type LocalKeyring,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  type CreateEngineClientOptions,
  createAppHostConfig,
} from "../../host/AppHostConfig";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import { useOptionalAppRuntimeLifecycle } from "./AppRuntimeLifecycleProvider";
import { EngineProvider, useOptionalEngineHost } from "./EngineProvider";
import {
  type AppEngineRuntimeMode,
  type AppRuntimeLifecycleContextValue,
  useAppRuntimeEngineBridge,
} from "./useAppRuntimeEngineBridge";

afterEach(cleanup);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeFakeEngineClient(label: string): {
  readonly client: EngineClient;
  readonly label: string;
  closed: () => boolean;
} {
  let isClosed = false;
  const cachedLoadingViews = new Map<EngineSliceId, EngineSliceView>();
  const client: EngineClient = {
    async close() {
      isClosed = true;
    },
    async dispatch() {
      throw new Error("not used in lifecycle test");
    },
    async getRevisions() {
      return [];
    },
    getSnapshot<K extends EngineSliceId>(slice: K): EngineSliceView<K> {
      let view = cachedLoadingViews.get(slice);
      if (!view) {
        view = {
          error: null,
          revision: null,
          slice,
          state: null,
          status: "loading",
        };
        cachedLoadingViews.set(slice, view);
      }
      return view as EngineSliceView<K>;
    },
    onSyncError: () => () => undefined,
    onSyncStatus: () => () => undefined,
    async refreshSlice() {
      throw new Error("not used in lifecycle test");
    },
    subscribe: () => () => undefined,
  };
  return { client, closed: () => isClosed, label };
}

function makeFakeLocalKeyringFactory(sqliteKey: string): LocalKeyringFactory {
  const keyring: LocalKeyring = {
    close() {},
    async deleteSession() {},
    async getOrCreateSession() {
      return {
        deriveKey: async () => new Uint8Array(32).fill(0x5a),
        dispose() {},
        sqliteKey,
      } as unknown as Awaited<ReturnType<LocalKeyring["getOrCreateSession"]>>;
    },
    async loadSession() {
      return null;
    },
  };
  return () => keyring;
}

interface BridgeHarnessProps {
  readonly bootstrapSystem?: (
    client: EngineClient,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly createLocalKeyring?: LocalKeyringFactory | undefined;
  readonly isLocked: boolean;
  readonly mode: AppEngineRuntimeMode;
  readonly persistence?: "memory" | "opfs-sahpool";
  readonly restoreSession?: (
    client: EngineClient,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly sessionRestoreSettled: boolean;
  readonly signingFingerprint: string | null;
}

test("useAppRuntimeEngineBridge drives open, switch, lock, and retry recovery without double-opening in legacy mode", async () => {
  const openCalls: Array<{
    readonly deferred: Deferred<EngineClient>;
    readonly options: CreateEngineClientOptions;
    readonly blobKeySnapshot: Uint8Array | null;
  }> = [];
  const captured: {
    lifecycle: AppRuntimeLifecycleContextValue | null;
    activeClient: EngineClient | null;
  } = {
    activeClient: null,
    lifecycle: null,
  };
  let restoreDeferred = createDeferred<void>();
  let bootstrapDeferred = createDeferred<void>();

  function BridgeProbe(props: BridgeHarnessProps) {
    const engineHost = useOptionalEngineHost();
    captured.activeClient = engineHost?.client ?? null;
    captured.lifecycle = useAppRuntimeEngineBridge({
      bootstrapSystem: props.bootstrapSystem,
      createLocalKeyring: props.createLocalKeyring,
      engineHost,
      isLocked: props.isLocked,
      localIdentityNamespace: "pane-left",
      logError: () => {},
      mode: props.mode,
      persistence: props.persistence ?? "memory",
      restoreSession: props.restoreSession,
      sessionRestoreSettled: props.sessionRestoreSettled,
      signingFingerprint: props.signingFingerprint,
      systemBootstrapError: null,
      systemBootstrapStatus: "idle",
    });
    return null;
  }

  const hostConfig = createAppHostConfig({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: (options) => {
      const deferred = createDeferred<EngineClient>();
      openCalls.push({
        blobKeySnapshot: options.blobKey ? options.blobKey.slice() : null,
        deferred,
        options,
      });
      return deferred.promise;
    },
    wsUrl: "ws://localhost:3001/events",
  });

  const keyringFactory = makeFakeLocalKeyringFactory(
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );

  const renderTree = (props: BridgeHarnessProps) => (
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <BridgeProbe {...props} />
      </EngineProvider>
    </AppHostConfigProvider>
  );

  const renderRust = (overrides: Partial<BridgeHarnessProps>) =>
    renderTree({
      bootstrapSystem: () => bootstrapDeferred.promise,
      createLocalKeyring: keyringFactory,
      isLocked: false,
      mode: "rust-engine",
      restoreSession: () => restoreDeferred.promise,
      sessionRestoreSettled: false,
      signingFingerprint: "fp-alice",
      ...overrides,
    });

  // 1. Legacy mode NEVER opens the Rust engine.
  const view = render(
    renderTree({
      createLocalKeyring: keyringFactory,
      isLocked: false,
      mode: "legacy",
      sessionRestoreSettled: true,
      signingFingerprint: "fp-alice",
    }),
  );
  expect(openCalls).toHaveLength(0);
  expect(captured.lifecycle?.mode).toBe("legacy");

  // 2. Opting into rust-engine mode while locked stays locked with 0 opens.
  view.rerender(renderRust({ isLocked: true }));
  expect(captured.lifecycle?.state.status).toBe("locked");
  expect(openCalls).toHaveLength(0);

  // 3. Unlock with fp-alice -> opening_engine -> EngineProvider.open().
  view.rerender(renderRust({ isLocked: false }));
  await waitFor(() => {
    expect(openCalls).toHaveLength(1);
    expect(captured.lifecycle?.state.status).toBe("opening_engine");
  });
  expect(openCalls[0]?.options.dbName).toBe("/app-identity-fp-alice.db");
  expect(openCalls[0]?.options.scopeKey).toBe("pane-left:fp-alice");
  expect(openCalls[0]?.options.key).toBe(
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  expect(openCalls[0]?.blobKeySnapshot?.byteLength).toBe(32);

  // 4. Switch identity mid-open (fp-alice -> fp-bob): supersedes open #1.
  view.rerender(renderRust({ signingFingerprint: "fp-bob" }));
  await waitFor(() => {
    expect(openCalls).toHaveLength(2);
    expect(openCalls[1]?.options.dbName).toBe("/app-identity-fp-bob.db");
  });

  // Stale open #1 completes late: closed immediately and never advances state.
  const aliceClient = makeFakeEngineClient("alice");
  await act(async () => {
    openCalls[0]?.deferred.resolve(aliceClient.client);
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(aliceClient.closed()).toBe(true);
  });
  expect(captured.lifecycle?.state.status).toBe("opening_engine");

  // Open #2 succeeds -> restoring_session -> bootstrapping -> ready.
  const bobClient = makeFakeEngineClient("bob");
  await act(async () => {
    openCalls[1]?.deferred.resolve(bobClient.client);
  });
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("restoring_session");
    expect(captured.activeClient).toBe(bobClient.client);
  });

  await act(async () => {
    restoreDeferred.resolve(undefined);
  });
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("bootstrapping");
  });

  await act(async () => {
    bootstrapDeferred.resolve(undefined);
  });
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("ready");
  });

  // 5. Lock while ready -> closes bobClient and enters locked.
  view.rerender(renderRust({ isLocked: true, signingFingerprint: "fp-bob" }));
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("locked");
    expect(bobClient.closed()).toBe(true);
    expect(captured.activeClient).toBeNull();
  });

  // 6. Unlock -> open fails -> error -> retry() -> succeeds -> ready.
  restoreDeferred = createDeferred<void>();
  bootstrapDeferred = createDeferred<void>();
  view.rerender(renderRust({ isLocked: false, signingFingerprint: "fp-bob" }));
  await waitFor(() => {
    expect(openCalls).toHaveLength(3);
  });
  await act(async () => {
    openCalls[2]?.deferred.reject(new Error("opfs lock busy"));
  });
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("error");
    if (captured.lifecycle?.state.status === "error") {
      expect(captured.lifecycle.state.error).toContain("opfs lock busy");
    }
  });

  act(() => {
    captured.lifecycle?.retry();
  });
  await waitFor(() => {
    expect(openCalls).toHaveLength(4);
    expect(captured.lifecycle?.state.status).toBe("opening_engine");
  });

  const recoveredClient = makeFakeEngineClient("bob-recovered");
  await act(async () => {
    openCalls[3]?.deferred.resolve(recoveredClient.client);
    restoreDeferred.resolve(undefined);
    bootstrapDeferred.resolve(undefined);
  });
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("ready");
    expect(captured.activeClient).toBe(recoveredClient.client);
  });

  view.unmount();
  expect(recoveredClient.closed()).toBe(true);
});

test("AppRuntimeProvider in rust-engine mode disables legacy SQLite worker and opens Rust engine on identity generation", async () => {
  let legacySqliteCalls = 0;
  const engineOpens: Array<CreateEngineClientOptions> = [];
  const fakeClient = makeFakeEngineClient("runtime-e2e");

  const captured: {
    generateKey: (() => Promise<boolean>) | null;
    lifecycle: AppRuntimeLifecycleContextValue | null;
  } = {
    generateKey: null,
    lifecycle: null,
  };

  function Probe() {
    captured.generateKey = useIdentity().generateKey;
    captured.lifecycle = useOptionalAppRuntimeLifecycle();
    return null;
  }

  const hostConfig = createAppHostConfig({
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: async (options) => {
      engineOpens.push(options);
      return fakeClient.client;
    },
    createSQLiteRuntime: () => {
      legacySqliteCalls += 1;
      throw new Error(
        "legacy SQLite worker must not spawn in rust-engine mode",
      );
    },
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppRuntimeProvider
      autoProvisionEnabled={false}
      engineRuntimeMode="rust-engine"
      hostConfig={hostConfig}
    >
      <Probe />
    </AppRuntimeProvider>,
  );

  expect(captured.lifecycle?.mode).toBe("rust-engine");
  expect(captured.lifecycle?.state.status).toBe("keyless");
  expect(legacySqliteCalls).toBe(0);
  expect(engineOpens).toHaveLength(0);

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("ready");
  });
  expect(legacySqliteCalls).toBe(0);
  expect(engineOpens).toHaveLength(1);
  expect(engineOpens[0]?.dbName).toMatch(/^\/app-identity-.+\.db$/u);

  view.unmount();
  expect(fakeClient.closed()).toBe(true);
});

test("useAppRuntimeEngineBridge fails hard on opfs-sahpool without local keyring and closes engine on bootstrap error", async () => {
  const openCalls: Array<CreateEngineClientOptions> = [];
  const createdClient = makeFakeEngineClient("bootstrap-fail");
  const captured: { lifecycle: AppRuntimeLifecycleContextValue | null } = {
    lifecycle: null,
  };

  function Probe(props: BridgeHarnessProps) {
    const engineHost = useOptionalEngineHost();
    captured.lifecycle = useAppRuntimeEngineBridge({
      bootstrapSystem: props.bootstrapSystem,
      createLocalKeyring: props.createLocalKeyring,
      engineHost,
      isLocked: props.isLocked,
      localIdentityNamespace: null,
      logError: () => {},
      mode: props.mode,
      persistence: props.persistence ?? "opfs-sahpool",
      sessionRestoreSettled: props.sessionRestoreSettled,
      signingFingerprint: props.signingFingerprint,
      systemBootstrapError: null,
      systemBootstrapStatus: "idle",
    });
    return null;
  }

  const hostConfig = createAppHostConfig({
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: async (options) => {
      openCalls.push(options);
      return createdClient.client;
    },
    wsUrl: "ws://localhost:3001/events",
  });

  // Persistent open without keyring MUST fail hard before calling open().
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe
          createLocalKeyring={undefined}
          isLocked={false}
          mode="rust-engine"
          persistence="opfs-sahpool"
          sessionRestoreSettled
          signingFingerprint="fp-no-keyring"
        />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("error");
  });
  expect(openCalls).toHaveLength(0);
  view.unmount();

  // Bootstrap failure after open closes the already-open engine cleanly.
  const bootstrapView = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe
          bootstrapSystem={async () => {
            throw new Error("schema bootstrap boom");
          }}
          createLocalKeyring={makeFakeLocalKeyringFactory(
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          )}
          isLocked={false}
          mode="rust-engine"
          persistence="memory"
          sessionRestoreSettled
          signingFingerprint="fp-bootstrap-fail"
        />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("error");
    expect(createdClient.closed()).toBe(true);
  });
  bootstrapView.unmount();
});
