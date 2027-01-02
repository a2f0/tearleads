import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "@tearleads/client-sdk/sqlite";
import { KeyingVerificationError } from "@tearleads/crypto";
import { useEffect, useRef } from "react";
import { useLog } from "../providers/logging/LogProvider";

// How many times to attempt a seed, and how long to wait between attempts. What
// a seed needs can arrive late: the peer's verified identity can come before
// the roster projection reflects the member-group write. A bounded retry closes
// that gap without polling forever.
const DEMO_SEED_MAX_ATTEMPTS = 10;
const DEMO_SEED_RETRY_MS = 2000;

/**
 * How one seed attempt ended. `busy` is an attempt the SQLite worker kept
 * refusing behind another tab's transaction, which spends none of the demo's
 * attempts (#3360).
 */
export type DemoSeedOutcome = "settled" | "unsettled" | "busy";

export interface DemoSeedLogger {
  readonly log: (message: string) => void;
  readonly logError: (message: string, error?: unknown) => void;
}

/** Attempts a demo retry loop has spent after one more failure. */
export function demoAttemptsAfterFailure(
  attempts: number,
  error: unknown,
): number {
  return classifyDatabaseFailure(error) === "busy" ? attempts : attempts + 1;
}

/**
 * Attempts a seed once, and logs `failure` if it fails. Throws only for an
 * identity that did not verify, which a retry must not hide.
 */
export async function attemptDemoSeed(input: {
  readonly failure: string;
  readonly isCurrent: (() => boolean) | undefined;
  readonly logger: DemoSeedLogger;
  /** Resolves to whether nothing is left to seed. */
  readonly seed: () => Promise<boolean>;
}): Promise<DemoSeedOutcome> {
  const { failure, isCurrent, logger, seed } = input;
  try {
    const settled = await retryWhileDatabaseBusy(seed, { isCurrent });
    return settled ? "settled" : "unsettled";
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      throw error;
    }
    // A refusal behind another tab's transaction is retried, not reported.
    if (classifyDatabaseFailure(error) === "busy") {
      logger.log(`${failure} The database is busy in another tab.`);
      return "busy";
    }
    logger.logError(failure, error);
    return "unsettled";
  }
}

export interface DemoSeed {
  /** `isCurrent` turns false once the pane has moved on to another seed. */
  readonly attempt: (isCurrent: () => boolean) => Promise<DemoSeedOutcome>;
  readonly onSettled?: (() => void) | undefined;
  /** Who seeds what for whom. A scope that settled is not seeded again. */
  readonly scope: string;
}

interface DemoSeedMessages {
  readonly gaveUp: string;
  readonly stopped: string;
}

/**
 * Attempts the seed until it settles, with a bounded number of retries. Pass
 * `null` while its preconditions do not hold, and the same object for as long
 * as nothing about the seed changes: another one starts over, and the attempt
 * in flight no longer counts. If that attempt finds an identity that does not
 * verify, it is still reported.
 */
export function useDemoSeedLoop(
  seed: DemoSeed | null,
  { gaveUp, stopped }: DemoSeedMessages,
): void {
  const { logError } = useLog();
  const settledScopeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!seed || settledScopeRef.current === seed.scope) {
      return;
    }
    const { attempt, onSettled, scope } = seed;
    let active = true;
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const run = async (): Promise<void> => {
      const outcome = await attempt(() => active);
      if (!active) {
        return;
      }
      if (outcome === "settled") {
        settledScopeRef.current = scope;
        onSettled?.();
        return;
      }
      // Another tab's transaction is not this seed's failure (#3360).
      if (outcome !== "busy") attempts += 1;
      if (attempts < DEMO_SEED_MAX_ATTEMPTS) {
        retryTimer = setTimeout(start, DEMO_SEED_RETRY_MS);
      } else {
        logError(`${gaveUp} after ${DEMO_SEED_MAX_ATTEMPTS} attempts.`);
      }
    };
    const start = (): void => {
      run().catch((error: unknown) => {
        active = false;
        logError(stopped, error);
      });
    };

    start();
    return () => {
      active = false;
      clearTimeout(retryTimer);
    };
  }, [gaveUp, logError, seed, stopped]);
}
