import { describe, expect, test } from "bun:test";
import {
  INITIAL_INLINE_BLAME_STATE,
  type InlineBlameReport,
  transitionInlineBlameState,
} from "./inlineBlameMachine";

const SAMPLE_REPORT: InlineBlameReport = {
  contributors: [
    {
      opCount: 5,
      writerKeyFingerprint: "fp-alice",
      writerUserId: "alice",
    },
  ],
  documentKind: "note",
  fieldBlame: [],
  rowBlame: [],
  textBlame: {
    ranges: [
      {
        authorityKind: "direct",
        endIndex: 5,
        startIndex: 0,
        text: "Hello",
        writerKeyFingerprint: "fp-alice",
        writerUserId: "alice",
      },
    ],
    totalCharacterCount: 5,
    unattributedCharacterCount: 0,
    writers: [
      {
        characterCount: 5,
        writerKeyFingerprint: "fp-alice",
        writerUserId: "alice",
      },
    ],
  },
};

describe("inlineBlameMachine", () => {
  test("toggles on, loads, refreshes on version change, and ignores stale request ids", () => {
    const loading = transitionInlineBlameState(INITIAL_INLINE_BLAME_STATE, {
      type: "toggled",
    });
    expect(loading.status).toBe("loading");
    if (loading.status !== "loading") return;

    // Stale request id is ignored.
    const ignored = transitionInlineBlameState(loading, {
      report: SAMPLE_REPORT,
      requestId: loading.requestId + 99,
      type: "loaded",
    });
    expect(ignored).toBe(loading);

    const ready = transitionInlineBlameState(loading, {
      report: SAMPLE_REPORT,
      requestId: loading.requestId,
      type: "loaded",
    });
    expect(ready.status).toBe("ready");

    // Version bump while open transitions to loading while retaining prior report.
    const refreshing = transitionInlineBlameState(ready, {
      type: "version-changed",
    });
    expect(refreshing.status).toBe("loading");
    if (refreshing.status !== "loading") return;
    expect(refreshing.report).toBe(SAMPLE_REPORT);
    expect(refreshing.requestId).toBeGreaterThan(loading.requestId);

    // A second consecutive version bump while still loading preserves the report
    // and advances requestId so the superseded load is ignored.
    const refreshingAgain = transitionInlineBlameState(refreshing, {
      type: "version-changed",
    });
    expect(refreshingAgain.status).toBe("loading");
    if (refreshingAgain.status !== "loading") return;
    expect(refreshingAgain.report).toBe(SAMPLE_REPORT);
    expect(refreshingAgain.requestId).toBeGreaterThan(refreshing.requestId);
    expect(
      transitionInlineBlameState(refreshingAgain, {
        report: SAMPLE_REPORT,
        requestId: refreshing.requestId,
        type: "loaded",
      }),
    ).toBe(refreshingAgain);

    // Document switch resets cleanly to off.
    const off = transitionInlineBlameState(refreshingAgain, {
      type: "document-changed",
    });
    expect(off.status).toBe("off");

    // Late failure after close is discarded.
    const stillOff = transitionInlineBlameState(off, {
      message: "boom",
      requestId: refreshingAgain.requestId,
      type: "failed",
    });
    expect(stillOff).toBe(off);
  });

  test("records matching error and toggles off cleanly", () => {
    const loading = transitionInlineBlameState(INITIAL_INLINE_BLAME_STATE, {
      type: "toggled",
    });
    if (loading.status !== "loading") throw new Error("expected loading");
    const errored = transitionInlineBlameState(loading, {
      message: "failed",
      requestId: loading.requestId,
      type: "failed",
    });
    expect(errored).toMatchObject({ message: "failed", status: "error" });
    const off = transitionInlineBlameState(errored, { type: "toggled" });
    expect(off.status).toBe("off");
  });
});
