import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
  EngineSliceId,
  EngineSliceView,
} from "@tearleads/client-sdk";

export interface FakeEngineClientHandle {
  readonly client: EngineClient;
  closed: () => boolean;
  deleted: () => boolean;
  terminated: () => boolean;
}

export function createFakeEngineClient(options?: {
  readonly dispatch?: (
    command: EngineClientCommand,
  ) => Promise<EngineClientCommandResult>;
}): FakeEngineClientHandle {
  let isClosed = false;
  let isDeleted = false;
  let isTerminated = false;
  const cachedLoadingViews = new Map<EngineSliceId, EngineSliceView>();

  const client: EngineClient = {
    async close() {
      isClosed = true;
    },
    async deleteDatabase() {
      isDeleted = true;
      isClosed = true;
    },
    async dispatch(command) {
      if (options?.dispatch) {
        return options.dispatch(command);
      }
      throw new Error(`unexpected command: ${command.method}`);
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
      throw new Error("not used in fake EngineClient");
    },
    subscribe: () => () => undefined,
    terminateNow() {
      isTerminated = true;
    },
  };

  return {
    client,
    closed: () => isClosed,
    deleted: () => isDeleted,
    terminated: () => isTerminated,
  };
}
