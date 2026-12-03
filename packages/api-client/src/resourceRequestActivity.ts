import type { HttpOperation } from "@tearleads/validators/operation";
import type { ApiRequestMetrics } from "./apiRequestMetrics";

export const resourceRequestActivity = Symbol("resourceRequestActivity");
export interface ResourceRequestActivity {
  start(
    metrics: ApiRequestMetrics,
    identity: string | null,
    operation: HttpOperation,
  ): void;
  finish(): void;
}

/** Start only at fetch dispatch. Release after the response has been read,
 * including on decode failure, cancellation, or an early return. */
export async function withResourceRequestActivity<TOptions extends object, T>(
  resourceIds: string | readonly string[],
  options: TOptions,
  request: (
    options: TOptions & { [resourceRequestActivity]: ResourceRequestActivity },
  ) => Promise<T>,
): Promise<T> {
  const ids = typeof resourceIds === "string" ? [resourceIds] : resourceIds;
  let releases: Array<() => void> | undefined;
  const activity: ResourceRequestActivity = {
    start(metrics, identity, operation) {
      releases ??= ids.map((id) =>
        metrics.beginResource(identity, operation, id),
      );
    },
    finish() {
      const toRelease = releases;
      releases = undefined;
      if (!toRelease) return;
      for (const finish of toRelease) {
        try {
          finish();
        } catch {
          // A host's instrumentation cannot change a request's outcome.
        }
      }
    },
  };
  try {
    return await request({ ...options, [resourceRequestActivity]: activity });
  } finally {
    activity.finish();
  }
}
