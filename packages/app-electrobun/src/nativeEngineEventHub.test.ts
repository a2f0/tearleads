import { describe, expect, test } from "bun:test";
import {
  NativeEngineEventPump,
  type NativeEngineEventsPollResult,
} from "./nativeEngineEventHub";

function parseOkPoll(result: NativeEngineEventsPollResult): unknown {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`unexpected poll failure: ${result.message}`);
  }
  return JSON.parse(result.payloadJson);
}

describe("NativeEngineEventPump", () => {
  test("returns closed immediately for stale or disabled epochs and delivers queued batches", async () => {
    const queued: Array<{ readonly type: string; readonly message: string }> =
      [];
    let pollCalls = 0;
    const pump = new NativeEngineEventPump((epoch) => {
      pollCalls += 1;
      const events = queued.splice(0, queued.length);
      return JSON.stringify({ closed: false, epoch, events });
    });

    // Disabled (epoch 0) returns closed immediately without polling.
    expect(parseOkPoll(await pump.waitForEvents(1, 500))).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    expect(pollCalls).toBe(0);

    pump.setEpoch(2);
    // Stale epoch 1 returns closed immediately.
    expect(parseOkPoll(await pump.waitForEvents(1, 500))).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });

    // Parked waiter wakes immediately when markActivity flushes a queued event.
    const pending = pump.waitForEvents(2, 5_000);
    queued.push({ message: "arrived", type: "syncTrace" });
    pump.markActivity();
    expect(parseOkPoll(await pending)).toEqual({
      closed: false,
      epoch: 2,
      events: [{ message: "arrived", type: "syncTrace" }],
    });

    // AbortSignal unparks cleanly with an empty non-closed batch.
    const abortController = new AbortController();
    const abortedWait = pump.waitForEvents(2, 5_000, abortController.signal);
    abortController.abort();
    expect(parseOkPoll(await abortedWait)).toEqual({
      closed: false,
      epoch: 2,
      events: [],
    });

    // Advancing epoch or closing resolves all parked waiters with closed: true.
    const waiterA = pump.waitForEvents(2, 5_000);
    const waiterB = pump.waitForEvents(2, 5_000);
    pump.close();
    expect(parseOkPoll(await waiterA)).toEqual({
      closed: true,
      epoch: 2,
      events: [],
    });
    expect(parseOkPoll(await waiterB)).toEqual({
      closed: true,
      epoch: 2,
      events: [],
    });
  });

  test("resolves all waiters on the same epoch when poll returns closed: true", async () => {
    let closed = false;
    let leaseExpiredCount = 0;
    const pump = new NativeEngineEventPump(
      (epoch) => JSON.stringify({ closed, epoch, events: [] }),
      {
        leaseGraceMs: 25,
        onLeaseExpired: () => {
          leaseExpiredCount += 1;
        },
      },
    );
    pump.setEpoch(1);
    const w1 = pump.waitForEvents(1, 5_000);
    const w2 = pump.waitForEvents(1, 5_000);
    closed = true;
    pump.flush();
    expect(parseOkPoll(await w1)).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    expect(parseOkPoll(await w2)).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    // Server-closed stream disables the epoch and does not arm the lease timer.
    await Bun.sleep(50);
    expect(leaseExpiredCount).toBe(0);
  });

  test("surfaces poll exceptions as retryable failures without closing the stream", async () => {
    let shouldThrow = true;
    const pump = new NativeEngineEventPump((epoch) => {
      if (shouldThrow) {
        throw new Error("transient FFI failure");
      }
      return JSON.stringify({
        closed: false,
        epoch,
        events: [{ message: "recovered", type: "syncTrace" }],
      });
    });
    pump.setEpoch(1);

    const originalError = console.error;
    console.error = () => {};
    try {
      const failed = await pump.waitForEvents(1, 500);
      expect(failed).toEqual({
        message: "transient FFI failure",
        ok: false,
      });

      shouldThrow = false;
      const recovered = await pump.waitForEvents(1, 500);
      expect(parseOkPoll(recovered)).toEqual({
        closed: false,
        epoch: 1,
        events: [{ message: "recovered", type: "syncTrace" }],
      });
    } finally {
      console.error = originalError;
      pump.close();
    }
  });

  test("expires lease only when active without a parked poller", async () => {
    let expired = 0;
    const pump = new NativeEngineEventPump(
      (epoch) => JSON.stringify({ closed: false, epoch, events: [] }),
      {
        leaseGraceMs: 40,
        onLeaseExpired: () => {
          expired += 1;
        },
      },
    );
    pump.setEpoch(1);

    // While a poller is parked past leaseGraceMs, lease must not expire.
    const abortController = new AbortController();
    const parked = pump.waitForEvents(1, 5_000, abortController.signal);
    await Bun.sleep(70);
    expect(expired).toBe(0);

    // Once the poller aborts and nobody reconnects, lease expires promptly.
    abortController.abort();
    await parked;
    await Bun.sleep(70);
    expect(expired).toBe(1);
    pump.close();
  });

  test("disables pump without arming lease and fires onEpochClosed when closure is first seen at long-poll timeout", async () => {
    let pollCount = 0;
    let leaseExpired = 0;
    let epochClosed = 0;
    const pump = new NativeEngineEventPump(
      (epoch) => {
        pollCount += 1;
        // First two immediate polls (for w1 and w2) are empty; final poll on w1
        // timeout reports closed: true.
        const closed = pollCount >= 3;
        return JSON.stringify({ closed, epoch, events: [] });
      },
      {
        leaseGraceMs: 30,
        onEpochClosed: () => {
          epochClosed += 1;
        },
        onLeaseExpired: () => {
          leaseExpired += 1;
        },
      },
    );
    pump.setEpoch(1);
    const w1 = pump.waitForEvents(1, 25);
    const w2 = pump.waitForEvents(1, 5_000);
    expect(parseOkPoll(await w1)).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    expect(parseOkPoll(await w2)).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    expect(epochClosed).toBe(1);
    await Bun.sleep(60);
    expect(leaseExpired).toBe(0);
    pump.close();
  });

  test("renews lease on markActivity and invalidates stale expiry generations", async () => {
    const expiredGenerations: number[] = [];
    const pump = new NativeEngineEventPump(
      (epoch) => JSON.stringify({ closed: false, epoch, events: [] }),
      {
        leaseGraceMs: 55,
        onLeaseExpired: (generation) => {
          expiredGenerations.push(generation);
        },
      },
    );
    pump.setEpoch(1);

    // Periodic markActivity (simulating proto calls) keeps the lease alive well
    // past leaseGraceMs.
    for (let i = 0; i < 4; i += 1) {
      await Bun.sleep(25);
      pump.markActivity();
    }
    expect(expiredGenerations).toEqual([]);

    // Once idle, lease expires; a returning poll invalidates that generation.
    await Bun.sleep(80);
    expect(expiredGenerations).toHaveLength(1);
    const expiredGen = expiredGenerations[0] ?? -1;
    expect(pump.isLeaseExpired(expiredGen)).toBe(true);

    const ac = new AbortController();
    const parked = pump.waitForEvents(1, 5_000, ac.signal);
    expect(pump.isLeaseExpired(expiredGen)).toBe(false);
    ac.abort();
    await parked;
    pump.close();
  });
});
