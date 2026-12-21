import type { EngineClient, EngineWasmSyncStatus } from "@tearleads/client-sdk";

export interface MockEngineCommand {
  readonly method?: string;
  readonly [key: string]: unknown;
}

export interface MockEngineClientController {
  readonly client: EngineClient;
  readonly dispatched: Array<MockEngineCommand>;
  emitSlice: (slice: string, state?: unknown) => void;
  emitSyncStatus: (status: Partial<EngineWasmSyncStatus>) => void;
  setSyncStatus: (status: Partial<EngineWasmSyncStatus>) => void;
}

export function createIdleEngineSyncStatus(
  overrides: Partial<EngineWasmSyncStatus> = {},
): EngineWasmSyncStatus {
  return {
    authenticated: true,
    credentialsInstalled: true,
    effects: [],
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "disconnected",
    rootListingConfirmed: false,
    rootListingConfirmedAt: null,
    rootRefreshInProgress: false,
    treeReady: false,
    ...overrides,
  };
}

export function createReadyEngineSyncStatus(
  overrides: Partial<EngineWasmSyncStatus> = {},
): EngineWasmSyncStatus {
  return createIdleEngineSyncStatus({
    activeForegroundWorkflowIds: [],
    activeHttpRequestIds: [],
    discoveryHttpInFlight: false,
    realtimeState: "acknowledged",
    rootListingConfirmed: true,
    treeReady: true,
    ...overrides,
  });
}

/**
 * Lightweight `EngineClient` test double supporting slice notifications,
 * `onSyncStatus` push events, and custom `dispatch` overrides.
 */
export function createMockEngineClient(
  options: {
    readonly dispatch?: (
      command: MockEngineCommand,
    ) => Promise<unknown> | unknown;
    readonly initialSyncStatus?: Partial<EngineWasmSyncStatus> | undefined;
  } = {},
): MockEngineClientController {
  const dispatched: Array<MockEngineCommand> = [];
  const sliceListeners = new Map<string, Set<(state: unknown) => void>>();
  const sliceSnapshots = new Map<string, unknown>();
  const syncStatusListeners = new Set<(status: EngineWasmSyncStatus) => void>();
  let currentSyncStatus = createIdleEngineSyncStatus(options.initialSyncStatus);
  let sliceRevision = 0;
  const idleSnapshot = { status: "idle" } as const;
  const syncQueuesInitialSnapshot = {
    revision: 0,
    state: { intents: [], notices: [], syncStatus: null },
    status: "ready",
  } as const;

  const client = {
    close: async () => undefined,
    dispatch: async (command: MockEngineCommand) => {
      dispatched.push(command);
      if (options.dispatch) {
        const result = await options.dispatch(command);
        if (result !== undefined) return result;
      }
      if (command.method === "syncStatus") {
        return { kind: "syncStatus", status: currentSyncStatus };
      }
      if (command.method === "listDownloadHistory") {
        return { items: [], kind: "downloadHistory" };
      }
      if (command.method === "clearDownloadHistory") {
        return { cleared: false, kind: "downloadHistoryCleared" };
      }
      return { kind: "ok" };
    },
    getSnapshot: (slice?: string) => {
      if (!slice) return idleSnapshot;
      const existing = sliceSnapshots.get(slice);
      if (existing !== undefined) return existing;
      return slice === "sync-queues" ? syncQueuesInitialSnapshot : idleSnapshot;
    },
    onSyncStatus: (listener: (status: EngineWasmSyncStatus) => void) => {
      syncStatusListeners.add(listener);
      return () => {
        syncStatusListeners.delete(listener);
      };
    },
    refreshSlice: async () => undefined,
    subscribe: (slice: string, listener: (state: unknown) => void) => {
      let set = sliceListeners.get(slice);
      if (!set) {
        set = new Set();
        sliceListeners.set(slice, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
  } as unknown as EngineClient;

  return {
    client,
    dispatched,
    emitSlice(slice, state = { intents: [], notices: [], syncStatus: null }) {
      sliceRevision += 1;
      const snapshot = { revision: sliceRevision, state, status: "ready" };
      sliceSnapshots.set(slice, snapshot);
      const set = sliceListeners.get(slice);
      if (!set) return;
      for (const listener of [...set]) {
        listener(snapshot);
      }
    },
    emitSyncStatus(overrides) {
      currentSyncStatus = createIdleEngineSyncStatus(overrides);
      for (const listener of [...syncStatusListeners]) {
        listener(currentSyncStatus);
      }
    },
    setSyncStatus(overrides) {
      currentSyncStatus = createIdleEngineSyncStatus(overrides);
    },
  };
}
