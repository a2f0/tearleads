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

function captureReportedFailureCounts(sdk: Tearleads): Map<string, number> {
  return new Map(
    sdk.apiRequests.getReportedFailures(sdk.identity.signingFingerprint),
  );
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
 * Tracks reported (unrecovered) API failures relative to a run-start baseline
 * rather than raw HTTP 4xx/5xx attempts, so handled SDK retries (such as a
 * `409 document_sync_state_stale` or `409 attachment_access_state_stale`
 * caused by concurrent group/container changes, or transparent `401` renewals)
 * and prior session failures do not abort a healthy run.
 */
export function createLiveSeedSession(
  options: LiveSeedSessionOptions,
): SeedSession {
  const { log, onExpectedFailure, sdk, signal } = options;
  const userId = sdk.session.userId;
  if (!userId) {
    throw new Error("Seeding requires a signed-in account.");
  }
  const baselineFailed = captureReportedFailureCounts(sdk);
  const expectedFailures = new Map<string, number>();

  const recordExpectedSeedFailure = (reason: ExpectedSeedFailure): void => {
    const endpoint = EXPECTED_SEED_FAILURE_ENDPOINTS[reason];
    expectedFailures.set(endpoint, (expectedFailures.get(endpoint) ?? 0) + 1);
    onExpectedFailure?.(reason);
  };

  const assertNoFailures = (): void => {
    const current = captureReportedFailureCounts(sdk);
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
