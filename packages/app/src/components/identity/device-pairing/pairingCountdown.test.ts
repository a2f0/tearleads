import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  formatPairingCountdown,
  usePairingCountdown,
} from "./pairingCountdown";

afterEach(() => {
  cleanup();
});

test("formatPairingCountdown formats remaining milliseconds as M:SS", () => {
  expect(formatPairingCountdown(0)).toBe("0:00");
  expect(formatPairingCountdown(-5_000)).toBe("0:00");
  expect(formatPairingCountdown(1_000)).toBe("0:01");
  expect(formatPairingCountdown(1_200)).toBe("0:02");
  expect(formatPairingCountdown(65_000)).toBe("1:05");
  expect(formatPairingCountdown(300_000)).toBe("5:00");
});

test("usePairingCountdown ticks down future timestamps and marks expired at zero", () => {
  let now = 1_700_000_000_000;
  let tick: (() => void) | null = null;
  const nowSpy = spyOn(Date, "now").mockImplementation(() => now);
  const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
  ) => {
    tick = callback;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const clearIntervalSpy = spyOn(
    globalThis,
    "clearInterval",
  ).mockImplementation(() => undefined);

  try {
    const expiresAt = new Date(now + 2_000).toISOString();
    const { result } = renderHook(() => usePairingCountdown(expiresAt));
    expect(result.current).toEqual({
      countdownExpired: false,
      remainingLabel: "0:02",
    });

    now += 1_000;
    act(() => {
      tick?.();
    });
    expect(result.current).toEqual({
      countdownExpired: false,
      remainingLabel: "0:01",
    });

    now += 1_500;
    act(() => {
      tick?.();
    });
    expect(result.current).toEqual({
      countdownExpired: true,
      remainingLabel: "0:00",
    });
  } finally {
    nowSpy.mockRestore();
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  }
});

test("usePairingCountdown ignores past or invalid timestamps instead of falsely expiring", () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const { result: pastResult } = renderHook(() => usePairingCountdown(past));
  expect(pastResult.current).toEqual({
    countdownExpired: false,
    remainingLabel: null,
  });

  const { result: invalidResult } = renderHook(() =>
    usePairingCountdown("not-a-date"),
  );
  expect(invalidResult.current).toEqual({
    countdownExpired: false,
    remainingLabel: null,
  });

  const { result: nullResult } = renderHook(() => usePairingCountdown(null));
  expect(nullResult.current).toEqual({
    countdownExpired: false,
    remainingLabel: null,
  });
});
