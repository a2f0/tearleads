import { describe, expect, test } from "bun:test";
import {
  INITIAL_OWED_DISCOVERY_RESUME,
  transitionOwedDiscoveryResume,
} from "../../stores/local-projection/owedDiscoveryResumeMachine";
import {
  type CatchUpWait,
  IDLE_CATCH_UP,
  transitionCatchUp,
} from "./catchUpMachine";
import {
  STOPPED_UNACKNOWLEDGED_CATCH_UP,
  transitionUnacknowledgedCatchUp,
} from "./unacknowledgedCatchUpMachine";

function makeWait(known: readonly string[]): CatchUpWait {
  return {
    cancel: () => {},
    knownContainerIds: new Set(known),
    promise: Promise.resolve(),
  };
}

describe("Rust-backed reconciliation TS↔Proto sentinel identity parity", () => {
  test("catchUpMachine preserves wait object references and ignores stale waits", () => {
    const waitA = makeWait(["c1", "c2"]);
    const waitB = makeWait(["c1", "c2"]);

    const awaitingCrawl = transitionCatchUp(IDLE_CATCH_UP, {
      type: "acknowledged",
      wait: waitA,
    });
    expect(awaitingCrawl.status).toBe("awaitingCrawl");
    if (awaitingCrawl.status !== "awaitingCrawl") return;
    expect(awaitingCrawl.wait).toBe(waitA);

    // Second ack during awaitingCrawl shares waitA (never replaces it with waitB).
    const sharedCrawl = transitionCatchUp(awaitingCrawl, {
      type: "acknowledged",
      wait: waitB,
    });
    expect(sharedCrawl.status).toBe("awaitingCrawl");
    if (sharedCrawl.status !== "awaitingCrawl") return;
    expect(sharedCrawl.wait).toBe(waitA);
    expect(sharedCrawl.acknowledgements).toBe(2);

    // Stale waitB events leave the exact state reference unchanged.
    expect(
      transitionCatchUp(sharedCrawl, { type: "crawlSettled", wait: waitB }),
    ).toBe(sharedCrawl);
    expect(
      transitionCatchUp(sharedCrawl, { type: "turnTaken", wait: waitB }),
    ).toBe(sharedCrawl);

    // Settling waitA preserves waitA; superseding with waitB swaps to waitB.
    const awaitingTurn = transitionCatchUp(sharedCrawl, {
      type: "crawlSettled",
      wait: waitA,
    });
    expect(awaitingTurn.status).toBe("awaitingTurn");
    if (awaitingTurn.status !== "awaitingTurn") return;
    expect(awaitingTurn.wait).toBe(waitA);

    const superseded = transitionCatchUp(awaitingTurn, {
      type: "acknowledged",
      wait: waitB,
    });
    expect(superseded.status).toBe("awaitingCrawl");
    if (superseded.status !== "awaitingCrawl") return;
    expect(superseded.wait).toBe(waitB);

    // Stale waitA turnTaken cannot reset waitB's catch-up.
    expect(
      transitionCatchUp(superseded, { type: "turnTaken", wait: waitA }),
    ).toBe(superseded);
    expect(
      transitionCatchUp(superseded, { type: "turnTaken", wait: waitB }),
    ).toBe(IDLE_CATCH_UP);
  });

  test("unacknowledgedCatchUpMachine preserves run tokens and ignores stale settlements", () => {
    const runA = { id: "A" };
    const runB = { id: "B" };

    const scheduled = transitionUnacknowledgedCatchUp(
      STOPPED_UNACKNOWLEDGED_CATCH_UP,
      { eligible: true, type: "start" },
    );
    const runningA = transitionUnacknowledgedCatchUp(scheduled.state, {
      eligible: true,
      run: runA,
      type: "timer-fired",
    });
    expect(runningA.effect).toBe("run");
    expect(runningA.state.status).toBe("running");
    if (runningA.state.status !== "running") return;
    expect(runningA.state.run).toBe(runA);

    // Settling with stale runB leaves runA running.
    const staleSettle = transitionUnacknowledgedCatchUp(runningA.state, {
      eligible: true,
      run: runB,
      type: "sweep-settled",
    });
    expect(staleSettle.effect).toBe("none");
    expect(staleSettle.state.status).toBe("running");
    if (staleSettle.state.status !== "running") return;
    expect(staleSettle.state.run).toBe(runA);

    // Newer sweep-started swaps active run to runB; settling runA is ignored; runB settles.
    const runningB = transitionUnacknowledgedCatchUp(runningA.state, {
      run: runB,
      type: "sweep-started",
    });
    expect(runningB.state.status).toBe("running");
    if (runningB.state.status !== "running") return;
    expect(runningB.state.run).toBe(runB);

    const settledB = transitionUnacknowledgedCatchUp(runningB.state, {
      eligible: true,
      run: runB,
      type: "sweep-settled",
    });
    expect(settledB.effect).toBe("schedule");
    expect(settledB.state.status).toBe("scheduled");
  });

  test("owedDiscoveryResume stays waiting while same attempt is pending even when acknowledged is true", () => {
    const waiting = transitionOwedDiscoveryResume(
      INITIAL_OWED_DISCOVERY_RESUME,
      {
        acknowledged: false,
        pendingConnectAttempt: 5,
        type: "hydrated",
      },
    );
    expect(waiting).toEqual({
      resume: false,
      state: { attempt: 5, status: "awaiting-acknowledgement" },
    });

    const stillWaiting = transitionOwedDiscoveryResume(waiting.state, {
      acknowledged: true,
      pendingConnectAttempt: 5,
      type: "runtime",
    });
    expect(stillWaiting).toEqual({
      resume: false,
      state: { attempt: 5, status: "awaiting-acknowledgement" },
    });

    const settledAck = transitionOwedDiscoveryResume(stillWaiting.state, {
      acknowledged: true,
      pendingConnectAttempt: undefined,
      type: "runtime",
    });
    expect(settledAck).toEqual({
      resume: false,
      state: { status: "done" },
    });
  });
});
