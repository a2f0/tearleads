import { useEffect, useState } from "react";

const COUNTDOWN_TICK_MS = 1_000;

export interface PairingCountdown {
  /** True only when a live positive countdown actually reached zero. */
  readonly countdownExpired: boolean;
  /** Formatted `M:SS` remaining time while counting down, or null otherwise. */
  readonly remainingLabel: string | null;
}

export function formatPairingCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function parseExpiryMs(expiresAt: string | null): number | null {
  if (!expiresAt) return null;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Counts down a pairing rendezvous expiry without falsely flagging codes as
 * expired when device clocks are skewed ahead of the server (or in fixed-date
 * tests): only an expiry that begins in the future ticks down and flips
 * `countdownExpired` upon reaching zero.
 */
export function usePairingCountdown(
  expiresAt: string | null,
): PairingCountdown {
  const targetMs = parseExpiryMs(expiresAt);
  const [tracking, setTracking] = useState<{
    readonly expiresAt: string;
    readonly remainingMs: number;
  } | null>(() => {
    if (!expiresAt || targetMs === null) return null;
    const initial = targetMs - Date.now();
    return initial > 0 ? { expiresAt, remainingMs: initial } : null;
  });

  useEffect(() => {
    if (!expiresAt || targetMs === null) {
      setTracking(null);
      return;
    }
    const initial = targetMs - Date.now();
    if (initial <= 0) {
      setTracking(null);
      return;
    }
    setTracking({ expiresAt, remainingMs: initial });
    const interval = setInterval(() => {
      const remaining = targetMs - Date.now();
      if (remaining <= 0) {
        setTracking({ expiresAt, remainingMs: 0 });
        clearInterval(interval);
        return;
      }
      setTracking({ expiresAt, remainingMs: remaining });
    }, COUNTDOWN_TICK_MS);
    return () => {
      clearInterval(interval);
    };
  }, [expiresAt, targetMs]);

  if (!tracking || tracking.expiresAt !== expiresAt) {
    return { countdownExpired: false, remainingLabel: null };
  }
  if (tracking.remainingMs <= 0) {
    return { countdownExpired: true, remainingLabel: "0:00" };
  }
  return {
    countdownExpired: false,
    remainingLabel: formatPairingCountdown(tracking.remainingMs),
  };
}
