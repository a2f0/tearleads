import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { SuppressDocumentFind } from "./DocumentFindScope";
import type { DocumentFindState } from "./documentFindMachine";
import { useViewerFindState, viewerFindModel } from "./useDocumentFindState";

afterEach(cleanup);

const OPEN: DocumentFindState = {
  activeIndex: 2,
  focusRevision: 3,
  matchCase: true,
  matchCount: 5,
  pending: true,
  query: "alpha",
  scrollRevision: 4,
  status: "open",
  truncated: true,
};

test("a viewer that becomes disabled closes Find for good", () => {
  const hook = renderHook(
    ({ enabled }) => useViewerFindState({ documentKey: "document", enabled }),
    { initialProps: { enabled: true } },
  );
  act(() => hook.result.current.dispatch({ type: "opened" }));
  expect(hook.result.current.state.status).toBe("open");

  hook.rerender({ enabled: false });
  hook.rerender({ enabled: true });

  expect(hook.result.current.available).toBe(true);
  expect(hook.result.current.state.status).toBe("closed");
});

test("Find is not available in an embedded preview", () => {
  const hook = renderHook(
    () => useViewerFindState({ documentKey: "document", enabled: true }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <SuppressDocumentFind>{children}</SuppressDocumentFind>
      ),
    },
  );

  expect(hook.result.current.available).toBe(false);
});

test("the bar shows an open Find, and nothing found otherwise", () => {
  const { status: _status, ...shown } = OPEN;
  expect(viewerFindModel(OPEN, true)).toEqual({
    ...shown,
    available: true,
    isOpen: true,
  });

  const nothingFound = {
    activeIndex: -1,
    focusRevision: 0,
    isOpen: false,
    matchCase: true,
    matchCount: 0,
    pending: false,
    query: "",
    scrollRevision: 0,
    truncated: false,
  };
  expect(viewerFindModel(OPEN, false)).toEqual({
    ...nothingFound,
    available: false,
  });
  expect(
    viewerFindModel(
      { lastQuery: "alpha", matchCase: true, status: "closed" },
      true,
    ),
  ).toEqual({ ...nothingFound, available: true });
});
