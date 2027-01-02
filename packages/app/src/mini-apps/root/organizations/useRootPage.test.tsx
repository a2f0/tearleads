import { afterEach, expect, test } from "bun:test";
import type { RootRequestOutcome } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { type RootPageQuery, useRootPage } from "./useRootPage";

afterEach(cleanup);
type Page = { items: string[]; nextCursor: string | null };
function page(
  items: string[],
  nextCursor: string | null = null,
): RootRequestOutcome<Page> {
  return { ok: true, data: { items, nextCursor } };
}

test("changing the query drops a late reply from the previous listing", async () => {
  let release: ((result: RootRequestOutcome<Page>) => void) | undefined;
  const stale = new Promise<RootRequestOutcome<Page>>((resolve) => {
    release = resolve;
  });
  const oldRequest = () => stale;
  const newRequest = async () => page(["new organization"]);
  const view = renderHook(({ request }) => useRootPage(request), {
    initialProps: { request: oldRequest },
  });
  view.rerender({ request: newRequest });
  await waitFor(() =>
    expect(view.result.current.items).toEqual(["new organization"]),
  );
  await act(async () => {
    release?.(page(["old organization"]));
  });
  expect(view.result.current.items).toEqual(["new organization"]);
});

test("paging appends rows and a failed refresh cannot resume an old cursor", async () => {
  let fail = false;
  const queries: RootPageQuery[] = [];
  const request = async (query: RootPageQuery) => {
    queries.push(query);
    if (fail) throw new Error("Connection lost");
    return query.cursor === undefined
      ? page(["first"], "next")
      : page(["second"]);
  };
  const view = renderHook(() => useRootPage(request));
  await waitFor(() => expect(view.result.current.nextCursor).toBe("next"));
  act(() => view.result.current.loadMore());
  await waitFor(() =>
    expect(view.result.current.items).toEqual(["first", "second"]),
  );
  act(() => view.result.current.refresh());
  await waitFor(() => expect(view.result.current.nextCursor).toBe("next"));
  fail = true;
  act(() => view.result.current.refresh());
  await waitFor(() =>
    expect(view.result.current.error).toBe("Connection lost"),
  );
  expect(view.result.current.items).toEqual([]);
  expect(view.result.current.nextCursor).toBeNull();
  act(() => view.result.current.loadMore());
  expect(queries).toEqual([{}, { cursor: "next" }, {}, {}]);
});

test("a page's context lands only with the latest page and survives a refresh", async () => {
  type ContextPage = Page & { context: string };
  const landed = (context: string): RootRequestOutcome<ContextPage> => ({
    ok: true,
    data: { context, items: [context], nextCursor: null },
  });
  let release: ((result: RootRequestOutcome<ContextPage>) => void) | undefined;
  const stale = new Promise<RootRequestOutcome<ContextPage>>((resolve) => {
    release = resolve;
  });
  let pending: Promise<RootRequestOutcome<ContextPage>> | null = null;
  const oldRequest = () => stale;
  const newRequest = () => pending ?? Promise.resolve(landed("new"));
  const view = renderHook(({ request }) => useRootPage(request), {
    initialProps: { request: oldRequest },
  });
  view.rerender({ request: newRequest });
  await waitFor(() => expect(view.result.current.context).toBe("new"));
  await act(async () => {
    release?.(landed("old"));
  });
  expect(view.result.current.context).toBe("new");

  pending = new Promise(() => undefined);
  act(() => view.result.current.refresh());
  expect(view.result.current.items).toEqual([]);
  expect(view.result.current.context).toBe("new");
});
