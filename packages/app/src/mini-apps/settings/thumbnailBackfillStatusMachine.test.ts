import { expect, test } from "bun:test";
import type { Thumbnails } from "@tearleads/client-sdk";
import {
  HIDDEN_THUMBNAIL_BACKFILL_STATUS,
  shownThumbnailBackfillMessage,
  type ThumbnailBackfillStatusEvent,
  type ThumbnailBackfillStatusState,
  transitionThumbnailBackfillStatus,
} from "./thumbnailBackfillStatusMachine";

const running = (
  done: number,
  total: number,
): ThumbnailBackfillStatusEvent => ({
  phase: { done, status: "running", total },
  type: "phase-changed",
});

const resting = (
  status: Exclude<Thumbnails["backfill"]["status"], "running">,
): ThumbnailBackfillStatusEvent => ({
  phase: { status },
  type: "phase-changed",
});

const elapsed: ThumbnailBackfillStatusEvent = { type: "delay-elapsed" };
const reset: ThumbnailBackfillStatusEvent = { type: "reset" };

function run(
  events: ReadonlyArray<ThumbnailBackfillStatusEvent>,
  from: ThumbnailBackfillStatusState = HIDDEN_THUMBNAIL_BACKFILL_STATUS,
): ThumbnailBackfillStatusState {
  return events.reduce(transitionThumbnailBackfillStatus, from);
}

test("brief backfill passes settle before enterMs without ever showing", () => {
  const entering = run([running(0, 0)]);
  expect(entering).toEqual({
    hasProgress: false,
    message: "Checking for attachments without thumbnails…",
    status: "entering",
  });
  expect(shownThumbnailBackfillMessage(entering)).toBeNull();
  expect(run([running(0, 0), resting("idle")])).toBe(
    HIDDEN_THUMBNAIL_BACKFILL_STATUS,
  );
  expect(run([running(0, 1), running(1, 1), resting("idle")])).toBe(
    HIDDEN_THUMBNAIL_BACKFILL_STATUS,
  );
});

test("progress updates during entering surface the latest clamped count on reveal", () => {
  const revealed = run([
    running(0, 0),
    running(3, 10),
    running(12, 10),
    elapsed,
  ]);
  expect(revealed).toEqual({
    hasProgress: true,
    message: "Generating thumbnails: 10 of 10",
    status: "visible",
  });
  expect(shownThumbnailBackfillMessage(revealed)).toBe(
    "Generating thumbnails: 10 of 10",
  );
});

test("visible progress holds steady across chained total=0 passes instead of flashing Checking", () => {
  const visible = run([running(2, 5), elapsed]);
  const chained = transitionThumbnailBackfillStatus(visible, running(0, 0));
  expect(chained).toBe(visible);
  expect(shownThumbnailBackfillMessage(chained)).toBe(
    "Generating thumbnails: 2 of 5",
  );
  const nextBatch = transitionThumbnailBackfillStatus(chained, running(0, 3));
  expect(shownThumbnailBackfillMessage(nextBatch)).toBe(
    "Generating thumbnails: 0 of 3",
  );
});

test("leaving holds the last message across real follow-up work and ignores no-op checks", () => {
  const leaving = run([running(3, 3), elapsed, resting("idle")]);
  expect(leaving).toEqual({
    message: "Generating thumbnails: 3 of 3",
    status: "leaving",
  });
  expect(shownThumbnailBackfillMessage(leaving)).toBe(
    "Generating thumbnails: 3 of 3",
  );

  // A no-op check during leaving neither replaces the text nor restarts the timer.
  const duringCheck = transitionThumbnailBackfillStatus(leaving, running(0, 0));
  expect(duringCheck).toBe(leaving);
  expect(transitionThumbnailBackfillStatus(duringCheck, resting("idle"))).toBe(
    leaving,
  );

  // Real work resuming within the exit window returns straight to visible.
  const resumed = transitionThumbnailBackfillStatus(leaving, running(1, 4));
  expect(resumed).toEqual({
    hasProgress: true,
    message: "Generating thumbnails: 1 of 4",
    status: "visible",
  });

  // Letting the exit delay expire hides cleanly.
  expect(transitionThumbnailBackfillStatus(leaving, elapsed)).toBe(
    HIDDEN_THUMBNAIL_BACKFILL_STATUS,
  );
});

test("off, waiting, and reset hide immediately from any active state", () => {
  const entering = run([running(0, 2)]);
  const visible = run([running(1, 2), elapsed]);
  const leaving = run([running(2, 2), elapsed, resting("idle")]);

  for (const state of [entering, visible, leaving]) {
    expect(transitionThumbnailBackfillStatus(state, resting("off"))).toBe(
      HIDDEN_THUMBNAIL_BACKFILL_STATUS,
    );
    expect(transitionThumbnailBackfillStatus(state, resting("waiting"))).toBe(
      HIDDEN_THUMBNAIL_BACKFILL_STATUS,
    );
    expect(transitionThumbnailBackfillStatus(state, reset)).toBe(
      HIDDEN_THUMBNAIL_BACKFILL_STATUS,
    );
  }
});

test("no-op and stray events preserve state identity", () => {
  expect(
    transitionThumbnailBackfillStatus(
      HIDDEN_THUMBNAIL_BACKFILL_STATUS,
      resting("idle"),
    ),
  ).toBe(HIDDEN_THUMBNAIL_BACKFILL_STATUS);
  expect(
    transitionThumbnailBackfillStatus(
      HIDDEN_THUMBNAIL_BACKFILL_STATUS,
      elapsed,
    ),
  ).toBe(HIDDEN_THUMBNAIL_BACKFILL_STATUS);
  expect(
    transitionThumbnailBackfillStatus(HIDDEN_THUMBNAIL_BACKFILL_STATUS, reset),
  ).toBe(HIDDEN_THUMBNAIL_BACKFILL_STATUS);

  const visible = run([running(1, 3), elapsed]);
  expect(transitionThumbnailBackfillStatus(visible, elapsed)).toBe(visible);
  expect(transitionThumbnailBackfillStatus(visible, running(1, 3))).toBe(
    visible,
  );
});
