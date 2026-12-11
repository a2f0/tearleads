import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  removeUserAgentData,
  stubUserAgentData,
} from "../../../../test/helpers/userAgentDataStub";
import { useHighEntropyHints } from "./environmentSources";

afterEach(() => {
  cleanup();
  removeUserAgentData();
});

test("the hints render once UA-CH resolves them", async () => {
  stubUserAgentData(async () => ({ platformVersion: "26.1.0" }));
  const { result } = renderHook(() => useHighEntropyHints());
  expect(result.current).toEqual({});
  await waitFor(() => {
    expect(result.current).toEqual({ platformVersion: "26.1.0" });
  });
});

test("without UA-CH, or when it refuses, the first render's hints stay", async () => {
  for (const stub of [
    () => undefined,
    () => stubUserAgentData(() => Promise.reject(new Error("NotAllowed"))),
  ]) {
    stub();
    const { result, unmount } = renderHook(() => useHighEntropyHints());
    const first = result.current;
    // Let the read settle and any state update render.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current).toBe(first);
    expect(first).toEqual({});
    unmount();
    removeUserAgentData();
  }
});
