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

/**
 * Subscribes to engine slice invalidation batches that include every slice in
 * `requiredSlices`, without forcing a `getSliceSnapshot` read.
 *
 * Falls back to {@link subscribeEngineSliceUpdates} on `requiredSlices[0]`
 * when `client.onSlicesInvalidated` is unavailable (e.g. minimal test doubles).
 */
export function subscribeEngineSliceInvalidations(
  client: EngineClient,
  requiredSlices: readonly [EngineSliceId, ...EngineSliceId[]],
  onChange: () => void,
): () => void {
  if (typeof client.onSlicesInvalidated === "function") {
    return client.onSlicesInvalidated((slices) => {
      if (requiredSlices.every((slice) => slices.includes(slice))) {
        onChange();
      }
    });
  }
  return subscribeEngineSliceUpdates(client, requiredSlices[0], () => {
    onChange();
  });
}
