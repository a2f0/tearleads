import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { createFakeDocumentIndexes } from "../../../test/helpers/engine/fakeDocumentIndexes";
import { useDocumentIndexMaintenance } from "./useDocumentIndexMaintenance";

afterEach(() => {
  cleanup();
});

test("retains the indexes while mounted and refreshes them on window focus", () => {
  const first = createFakeDocumentIndexes();
  const view = renderHook(
    ({ indexes }) => useDocumentIndexMaintenance(indexes),
    { initialProps: { indexes: first } },
  );
  expect(first.retainCount()).toBe(1);

  window.dispatchEvent(new Event("focus"));
  expect(first.refreshRequests()).toBe(1);

  // A new scope's indexes take over, and the previous ones are released.
  const second = createFakeDocumentIndexes();
  view.rerender({ indexes: second });
  expect(first.retainCount()).toBe(0);
  expect(second.retainCount()).toBe(1);
  window.dispatchEvent(new Event("focus"));
  expect(first.refreshRequests()).toBe(1);
  expect(second.refreshRequests()).toBe(1);

  view.unmount();
  expect(second.retainCount()).toBe(0);
  window.dispatchEvent(new Event("focus"));
  expect(second.refreshRequests()).toBe(1);
});
