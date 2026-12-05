import type { KeyValueStore } from "../runtime";

/**
 * Consumes one request from an atomic fixed-window bucket in `KeyValueStore`.
 * Returns `true` when the request is within `maxRequests` for `windowSeconds`,
 * or `false` once the bucket is exhausted.
 */
export async function consumeFixedWindowQuota(
  store: Pick<KeyValueStore, "incrementWindow">,
  input: {
    readonly key: string;
    readonly maxRequests: number;
    readonly windowSeconds: number;
  },
): Promise<boolean> {
  const count = await store.incrementWindow(input.key, input.windowSeconds);
  return count <= input.maxRequests;
}
