import { CONTAINER_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import type { ContainerWriterProjectionContext } from "../../workflows/containers/writerProjection/types";
import type { ApiServiceRuntime } from "../runtime";
import { createContainerWriterProjectionContext } from "./writerProjection";

/** Formats a lane-local access error, attaching the absence code when requested. */
export function toLaneAccessFailure<Status extends number>(
  error: { readonly message: string; readonly status: Status },
  includeNotFoundCode: boolean,
): {
  readonly code?: typeof CONTAINER_NOT_FOUND_ERROR_CODE;
  readonly error: string;
  readonly status: Status;
} {
  return {
    ...(includeNotFoundCode ? { code: CONTAINER_NOT_FOUND_ERROR_CODE } : {}),
    error: error.message,
    status: error.status,
  };
}

/** Creates a request-scoped writer-projection context with a principal policy cache. */
export function createLaneWriterProjectionContext(
  db: ApiServiceRuntime["db"],
): ContainerWriterProjectionContext {
  return {
    ...createContainerWriterProjectionContext(db),
    principalPolicyByReference: new Map(),
  };
}

/**
 * Executes one lane and converts lane-local errors via `mapError`.
 * A `null` mapping rethrows so fatal or malformed-request errors fail the batch.
 */
export async function runContainerLaneWithFailureMapping<TLaneResult, TFailure>(
  laneId: string,
  run: () => Promise<TLaneResult>,
  mapError: (error: unknown) => TFailure | null,
): Promise<TLaneResult | { failure: TFailure; laneId: string }> {
  try {
    return await run();
  } catch (error) {
    const failure = mapError(error);
    if (!failure) throw error;
    return { failure, laneId };
  }
}

/** Runs `run` against a read-only repeatable-read snapshot pinned onto `runtime`. */
export function runInReadOnlyRepeatableSnapshot<T>(
  runtime: ApiServiceRuntime,
  run: (pinned: ApiServiceRuntime) => Promise<T>,
): Promise<T> {
  return runtime.db.transaction((tx) => run({ ...runtime, db: tx }), {
    accessMode: "read only",
    isolationLevel: "repeatable read",
  });
}

/**
 * Runs `work` over every lane of a batched read with at most `concurrency`
 * in flight, and returns the results in lane order. The bound keeps a
 * request's database work to what a few singular reads would hold at once,
 * however many lanes it names. The first failure rejects, and no lane is
 * started after it.
 */
export async function mapLanesBounded<Lane, Result>(
  lanes: ReadonlyArray<Lane>,
  concurrency: number,
  work: (lane: Lane) => Promise<Result>,
): Promise<Result[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("Lanes are listed at least one at a time");
  }
  const results = new Array<Result>(lanes.length);
  // The workers share one iterator, so each lane is taken once.
  const pending = lanes.entries();
  let failed = false;
  const worker = async () => {
    for (const [index, lane] of pending) {
      if (failed) return;
      try {
        results[index] = await work(lane);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, lanes.length) }, worker),
  );
  return results;
}
