import type { Tearleads } from "@tearleads/client-sdk";
import {
  EXPECTED_SEED_FAILURE_ENDPOINTS,
  type ExpectedSeedFailure,
  type SeedSession,
  type SeedTracer,
} from "./seedSession";

export interface LiveSeedSessionOptions {
  readonly log?: ((message: string) => void) | undefined;
  readonly onExpectedFailure?:
    | ((reason: ExpectedSeedFailure) => void)
    | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
}

function captureFailedCounts(sdk: Tearleads): Map<string, number> {
  const snapshot = sdk.apiRequests.getSnapshot(sdk.identity.signingFingerprint);
  const counts = new Map<string, number>();
  for (const endpoint of snapshot.endpoints) {
    counts.set(`${endpoint.method} ${endpoint.path}`, endpoint.failed);
  }
  return counts;
}

function createLogTracer(
  log: ((message: string) => void) | undefined,
): SeedTracer {
  if (!log) {
    return {
      event() {},
      span(_name, work) {
        return work();
      },
    };
  }
  return {
    event(message) {
      log(`Seed: ${message}`);
    },
    async span(name, work) {
      log(`Seed: ${name}`);
      return work();
    },
  };
}

/**
 * Builds a `SeedSession` over a long-lived browser `Tearleads` SDK instance.
 * Tracks API failures relative to a run-start baseline rather than cumulative
 * session totals so prior transient network failures do not poison a later run.
 */
export function createLiveSeedSession(
  options: LiveSeedSessionOptions,
): SeedSession {
  const { log, onExpectedFailure, sdk, signal } = options;
  const userId = sdk.session.userId;
  if (!userId) {
    throw new Error("Seeding requires a signed-in account.");
  }
  const baselineFailed = captureFailedCounts(sdk);
  const expectedFailures = new Map<string, number>();

  const recordExpectedSeedFailure = (reason: ExpectedSeedFailure): void => {
    const endpoint = EXPECTED_SEED_FAILURE_ENDPOINTS[reason];
    expectedFailures.set(endpoint, (expectedFailures.get(endpoint) ?? 0) + 1);
    onExpectedFailure?.(reason);
  };

  const assertNoFailures = (): void => {
    const current = captureFailedCounts(sdk);
    const problems: string[] = [];
    for (const [endpoint, failed] of current) {
      const baseline = baselineFailed.get(endpoint) ?? 0;
      const expected = expectedFailures.get(endpoint) ?? 0;
      const unexpected = failed - baseline - expected;
      if (unexpected > 0) {
        problems.push(`${endpoint} failed ${unexpected} time(s)`);
      }
    }
    if (problems.length > 0) {
      throw new Error(
        `The API did not answer completely, so the result may be partial: ${problems.join("; ")}`,
      );
    }
  };

  return {
    assertNoFailures,
    recordExpectedSeedFailure,
    sdk,
    signal,
    tracer: createLogTracer(log),
    userId,
  };
}
