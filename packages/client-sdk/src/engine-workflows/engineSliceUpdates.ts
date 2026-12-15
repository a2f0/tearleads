import type {
  EngineClient,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceStateMap,
} from "../engine";

/**
 * Subscribes to subsequent ready updates of a Rust {@link EngineClient} slice,
 * skipping the initial ready hydration emission.
 */
export function subscribeEngineSliceUpdates<K extends EngineSliceId>(
  client: EngineClient,
  slice: K,
  onUpdate: (state: EngineSliceStateMap[K]) => void,
  params?: EngineSliceParamsMap[K],
): () => void {
  // EngineClient.subscribe only hydrates entries that are currently idle or
  // errored. If another consumer already hydrated this slice, or if it is
  // recovering from an error state, the very next ready emission is a real
  // state transition and must not be discarded.
  const initialStatus = client.getSnapshot(slice, params).status;
  let initialized = initialStatus === "ready" || initialStatus === "error";
  return client.subscribe(
    slice,
    () => {
      const view = client.getSnapshot(slice, params);
      if (view.status !== "ready") return;
      if (!initialized) {
        initialized = true;
        return;
      }
      onUpdate(view.state);
    },
    params,
  );
}
