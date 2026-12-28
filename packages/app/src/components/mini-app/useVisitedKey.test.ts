import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useVisitedKey } from "./useVisitedKey";

afterEach(cleanup);

/** Follows the open item from `openKey`, visiting or linking to others. */
function renderVisitedKey(openKey: string | null) {
  const view = renderHook((key: string | null) => useVisitedKey(key), {
    initialProps: openKey,
  });
  return {
    follow: (key: string | null) => view.rerender(key),
    visit: (key: string) => {
      act(() => view.result.current[1](key));
      view.rerender(key);
    },
    visited: () => view.result.current[0],
  };
}

test("an item opened here is visited until the reader is back from it", () => {
  const page = renderVisitedKey(null);
  page.visit("a");
  expect(page.visited()).toBe("a");
  page.follow(null);
  expect(page.visited()).toBeNull();
});

test("an item that a link opens is not visited, nor the one it leaves", () => {
  const page = renderVisitedKey("linked");
  expect(page.visited()).toBeNull();
  page.follow(null);
  page.visit("a");
  page.follow("linked");
  expect(page.visited()).toBeNull();
});

test("an item opened beside a linked one that is missing is visited", () => {
  const page = renderVisitedKey("missing");
  page.visit("a");
  expect(page.visited()).toBe("a");
});
