import { afterEach, expect, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
  type LocalKeyring,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { CreateEngineClientOptions } from "../../host/AppHostConfig";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";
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

function makeFakeEngineClient(label: string) {
  let isClosed = false;
  const unused = () => {
    throw new Error("not used in bridge test");
  };
  const noop = () => () => undefined;
  const client: EngineClient = {
    close: async () => {
      isClosed = true;
    },
    dispatch: async () => unused(),
    getRevisions: async () => [],
    getSnapshot: () => unused(),
    onSyncError: noop,
    onSyncStatus: noop,
    refreshSlice: async () => unused(),
    subscribe: noop,
  };
  return { client, closed: () => isClosed, label };
}

function makeFakeLocalKeyringFactory(sqliteKey: string): {
  readonly closedCount: () => number;
  readonly createdCount: () => number;
  readonly factory: LocalKeyringFactory;
} {
  let created = 0;
  let closed = 0;
  const factory: LocalKeyringFactory = () => {
    created += 1;
    return {
      close() {
        closed += 1;
      },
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
  };
  return { closedCount: () => closed, createdCount: () => created, factory };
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
  readonly systemBootstrapStatus?:
    | "idle"
    | "waiting"
    | "running"
    | "ready"
    | "error";
}

test("useAppRuntimeEngineBridge drives open, switch, lock, retry, and reuses one keyring", async () => {
  const openCalls: Array<{
    readonly deferred: Deferred<EngineClient>;
    readonly options: CreateEngineClientOptions;
    readonly blobKeySnapshot: Uint8Array | null;
  }> = [];
  const captured: {
    lifecycle: AppRuntimeLifecycleContextValue | null;
    activeClient: EngineClient | null;
  } = { activeClient: null, lifecycle: null };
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
      systemBootstrapStatus: props.systemBootstrapStatus ?? "idle",
    });
    return null;
  }

  const hostConfig = createHostConfigForTest({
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
  const keyringTracker = makeFakeLocalKeyringFactory(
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
      createLocalKeyring: keyringTracker.factory,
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
      createLocalKeyring: keyringTracker.factory,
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
  expect(openCalls[0]?.blobKeySnapshot?.byteLength).toBe(32);

  // 4. Switch identity mid-open (fp-alice -> fp-bob): supersedes open #1.
  view.rerender(renderRust({ signingFingerprint: "fp-bob" }));
  await waitFor(() => {
    expect(openCalls).toHaveLength(2);
    expect(openCalls[1]?.options.dbName).toBe("/app-identity-fp-bob.db");
  });

  const aliceClient = makeFakeEngineClient("alice");
  await act(async () => {
    openCalls[0]?.deferred.resolve(aliceClient.client);
    await Promise.resolve();
  });
  await waitFor(() => expect(aliceClient.closed()).toBe(true));
  expect(captured.lifecycle?.state.status).toBe("opening_engine");

  const bobClient = makeFakeEngineClient("bob");
  await act(async () => openCalls[1]?.deferred.resolve(bobClient.client));
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("restoring_session");
    expect(captured.activeClient).toBe(bobClient.client);
  });

  await act(async () => restoreDeferred.resolve(undefined));
  await waitFor(() =>
    expect(captured.lifecycle?.state.status).toBe("bootstrapping"),
  );
  await act(async () => bootstrapDeferred.resolve(undefined));
  await waitFor(() => expect(captured.lifecycle?.state.status).toBe("ready"));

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
  await waitFor(() => expect(openCalls).toHaveLength(3));
  await act(async () => openCalls[2]?.deferred.reject(new Error("opfs busy")));
  await waitFor(() => expect(captured.lifecycle?.state.status).toBe("error"));

  act(() => captured.lifecycle?.retry());
  await waitFor(() => expect(openCalls).toHaveLength(4));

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
  expect(keyringTracker.createdCount()).toBe(1);
  expect(keyringTracker.closedCount()).toBe(1);
});

test("useAppRuntimeEngineBridge waits for ready bootstrap, fails hard without keyring, and closes on error", async () => {
  const openCalls: Array<CreateEngineClientOptions> = [];
  let activeFake = makeFakeEngineClient("wait");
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
      systemBootstrapStatus: props.systemBootstrapStatus ?? "running",
    });
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: async (options) => {
      openCalls.push(options);
      return activeFake.client;
    },
    wsUrl: "ws://localhost:3001/events",
  });
  const mount = (props: BridgeHarnessProps) => (
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe {...props} />
      </EngineProvider>
    </AppHostConfigProvider>
  );

  // 1. Persistent open without keyring fails hard before calling open().
  const noKeyringView = render(
    mount({
      createLocalKeyring: undefined,
      isLocked: false,
      mode: "rust-engine",
      persistence: "opfs-sahpool",
      sessionRestoreSettled: true,
      signingFingerprint: "fp-no-keyring",
    }),
  );
  await waitFor(() => expect(captured.lifecycle?.state.status).toBe("error"));
  expect(openCalls).toHaveLength(0);
  noKeyringView.unmount();

  // 2. Without custom bootstrapSystem, stays in bootstrapping while running.
  const keyring = makeFakeLocalKeyringFactory(
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  ).factory;
  const waitView = render(
    mount({
      createLocalKeyring: keyring,
      isLocked: false,
      mode: "rust-engine",
      persistence: "memory",
      sessionRestoreSettled: true,
      signingFingerprint: "fp-wait",
      systemBootstrapStatus: "running",
    }),
  );
  await waitFor(() =>
    expect(captured.lifecycle?.state.status).toBe("bootstrapping"),
  );
  waitView.rerender(
    mount({
      createLocalKeyring: keyring,
      isLocked: false,
      mode: "rust-engine",
      persistence: "memory",
      sessionRestoreSettled: true,
      signingFingerprint: "fp-wait",
      systemBootstrapStatus: "ready",
    }),
  );
  await waitFor(() => expect(captured.lifecycle?.state.status).toBe("ready"));
  waitView.unmount();

  // 3. Bootstrap failure after open closes the already-open engine cleanly.
  activeFake = makeFakeEngineClient("fail");
  const failView = render(
    mount({
      bootstrapSystem: async () => {
        throw new Error("schema bootstrap boom");
      },
      createLocalKeyring: keyring,
      isLocked: false,
      mode: "rust-engine",
      persistence: "memory",
      sessionRestoreSettled: true,
      signingFingerprint: "fp-fail",
    }),
  );
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("error");
    expect(activeFake.closed()).toBe(true);
  });
  failView.unmount();
});

test("useAppRuntimeEngineBridge handles delayed client commit and logs close() rejection", async () => {
  const fakeClient = makeFakeEngineClient("delayed").client;
  const loggedErrors: Array<string> = [];
  let restoreRuns = 0;
  const captured: { lifecycle: AppRuntimeLifecycleContextValue | null } = {
    lifecycle: null,
  };
  const keyring = makeFakeLocalKeyringFactory(
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  ).factory;

  function CustomHostProbe({
    client,
    isLocked,
    open,
  }: {
    readonly client: EngineClient | null;
    readonly isLocked: boolean;
    readonly open: EngineHostContextValue["open"];
  }) {
    const hostState: EngineHostContextValue["state"] = client
      ? { client, requestId: 1, status: "ready" }
      : { requestId: 1, status: "opening" };
    const noopAsync = async () => undefined;
    const noop = () => undefined;
    const lifecycle = {
      activeDbName: null,
      activeSigningFingerprint: null,
      hasLifecycleOwner: false,
      runtimeState: null,
    };
    const engineHost: EngineHostContextValue = {
      available: true,
      client,
      close: async () => {
        throw new Error("close boom");
      },
      deleteDatabase: noopAsync,
      getHostSnapshot: () => ({ engineState: hostState, lifecycle }),
      lifecycleSnapshot: lifecycle,
      open,
      publishLifecycle: noop,
      purgeIdentityDatabase: noopAsync,
      reopenLifecycle: noop,
      retryLifecycle: noop,
      state: hostState,
      subscribeHostState: () => noop,
      terminateNow: noop,
      waitingForAnotherTab: false,
    };
    captured.lifecycle = useAppRuntimeEngineBridge({
      bootstrapSystem: async () => undefined,
      createLocalKeyring: keyring,
      engineHost,
      isLocked,
      localIdentityNamespace: null,
      logError: (message) => {
        loggedErrors.push(
          message instanceof Error ? message.message : String(message),
        );
      },
      mode: "rust-engine",
      persistence: "memory",
      restoreSession: async () => {
        restoreRuns += 1;
      },
      sessionRestoreSettled: false,
      signingFingerprint: "fp-delayed",
      systemBootstrapError: null,
      systemBootstrapStatus: "idle",
    });
    return null;
  }

  let openCalls = 0;
  const open: EngineHostContextValue["open"] = async () => {
    openCalls += 1;
    return fakeClient;
  };

  // Open succeeds before host commits `client` into context: stays in
  // `restoring_session` without wedging until `client` arrives on next render.
  const view = render(
    <CustomHostProbe client={null} isLocked={false} open={open} />,
  );
  await waitFor(() =>
    expect(captured.lifecycle?.state.status).toBe("restoring_session"),
  );
  expect(openCalls).toBe(1);
  expect(restoreRuns).toBe(0);

  view.rerender(
    <CustomHostProbe client={fakeClient} isLocked={false} open={open} />,
  );
  await waitFor(() => expect(captured.lifecycle?.state.status).toBe("ready"));
  expect(restoreRuns).toBe(1);

  // Locking triggers close(); its rejection must be caught and logged.
  view.rerender(
    <CustomHostProbe client={fakeClient} isLocked={true} open={open} />,
  );
  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("locked");
    expect(loggedErrors).toContain("Failed to close Rust engine");
  });

  view.unmount();
});
