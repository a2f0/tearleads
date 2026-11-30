import { expect, test } from "bun:test";
import { summarizePull } from "./coldPull";
import type { RequestInterval } from "./requestTimeline";

const VERIFY = "POST /auth/verify";
const PROJECTION = "GET /containers/{containerId}/writer-projection";
const SYNC = "POST /documents/{documentId}/sync";

function interval(
  startedAt: number,
  endedAt: number,
  route: string,
): RequestInterval {
  return { route, startedAt, endedAt };
}

test("a pull's requests are split by the phase that started them", () => {
  const summary = summarizePull({
    marks: { started: 0, signedIn: 10, listed: 40, idle: 100 },
    intervals: [
      interval(2, 9, VERIFY),
      // Two folder proofs fetched together while the tree is listed.
      interval(12, 30, PROJECTION),
      interval(13, 31, PROJECTION),
      // Metadata synced one folder after another.
      interval(41, 60, SYNC),
      interval(61, 99, SYNC),
      // Started as the device went idle: still part of the pull.
      interval(100, 104, SYNC),
    ],
  });
  expect(summary).toEqual({
    totalMs: 100,
    phases: {
      signIn: { durationMs: 10, requests: 1 },
      list: { durationMs: 30, requests: 2 },
      metadata: { durationMs: 60, requests: 3 },
    },
    requests: 6,
    byRoute: [
      { route: SYNC, count: 3 },
      { route: PROJECTION, count: 2 },
      { route: VERIFY, count: 1 },
    ],
    peakInFlight: 2,
    serialRequests: 5,
  });
});
