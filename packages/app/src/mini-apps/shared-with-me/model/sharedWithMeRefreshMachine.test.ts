import { describe, expect, test } from "bun:test";
import {
  IDLE_SHARED_WITH_ME_REFRESH,
  transitionSharedWithMeRefresh,
} from "./sharedWithMeRefreshMachine";

describe("transitionSharedWithMeRefresh", () => {
  test("starts from idle or failed and ignores concurrent starts", () => {
    const first = {};
    const second = {};

    const refreshing = transitionSharedWithMeRefresh(
      IDLE_SHARED_WITH_ME_REFRESH,
      { request: first, type: "started" },
    );
    expect(refreshing).toEqual({ request: first, status: "refreshing" });

    expect(
      transitionSharedWithMeRefresh(refreshing, {
        request: second,
        type: "started",
      }),
    ).toBe(refreshing);

    const failed = transitionSharedWithMeRefresh(refreshing, {
      message: "Refresh failed",
      request: first,
      type: "failed",
    });
    expect(failed).toEqual({ message: "Refresh failed", status: "failed" });

    expect(
      transitionSharedWithMeRefresh(failed, {
        request: second,
        type: "started",
      }),
    ).toEqual({ request: second, status: "refreshing" });
  });

  test("settles only the current request on succeed, interrupt, cancel, or fail", () => {
    const current = {};
    const stale = {};
    const refreshing = transitionSharedWithMeRefresh(
      IDLE_SHARED_WITH_ME_REFRESH,
      { request: current, type: "started" },
    );

    expect(
      transitionSharedWithMeRefresh(refreshing, {
        request: stale,
        type: "succeeded",
      }),
    ).toBe(refreshing);
    expect(
      transitionSharedWithMeRefresh(refreshing, {
        message: "Stale error",
        request: stale,
        type: "failed",
      }),
    ).toBe(refreshing);

    expect(
      transitionSharedWithMeRefresh(refreshing, {
        request: current,
        type: "succeeded",
      }),
    ).toBe(IDLE_SHARED_WITH_ME_REFRESH);
    expect(
      transitionSharedWithMeRefresh(refreshing, {
        request: current,
        type: "interrupted",
      }),
    ).toBe(IDLE_SHARED_WITH_ME_REFRESH);
    expect(
      transitionSharedWithMeRefresh(refreshing, {
        request: current,
        type: "cancelled",
      }),
    ).toBe(IDLE_SHARED_WITH_ME_REFRESH);
  });

  test("resets any state back to idle and ignores late settlements", () => {
    const request = {};
    const refreshing = transitionSharedWithMeRefresh(
      IDLE_SHARED_WITH_ME_REFRESH,
      { request, type: "started" },
    );
    const reset = transitionSharedWithMeRefresh(refreshing, { type: "reset" });
    expect(reset).toBe(IDLE_SHARED_WITH_ME_REFRESH);
    expect(transitionSharedWithMeRefresh(reset, { type: "reset" })).toBe(reset);
    expect(
      transitionSharedWithMeRefresh(reset, {
        message: "Late error",
        request,
        type: "failed",
      }),
    ).toBe(reset);
  });
});
