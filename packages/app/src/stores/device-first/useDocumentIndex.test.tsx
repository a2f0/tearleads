import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DomainScope,
  getOrCreateDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  createFakeDocumentIndexes,
  type FakeDocumentIndexes,
} from "../../../test/helpers/fakeDocumentIndexes";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useDocumentIndex } from "./useDocumentIndex";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (spies.length > 0) spies.pop()?.mockRestore();
});

/** Each `deviceFirst.open()` hands out the next fake, as a reopened scope would. */
function mockSdk(runtime: { domainScope: DomainScope }) {
  const opened: FakeDocumentIndexes[] = [];
  spies.push(
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      () =>
        ({
          state: { domainScope: runtime.domainScope },
        }) as unknown as ReturnType<
          typeof TearleadsProvider.useTearleadsRuntime
        >,
    ),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      deviceFirst: {
        open: () => {
          const documentIndexes = createFakeDocumentIndexes();
          opened.push(documentIndexes);
          return { documentIndexes };
        },
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );
  return opened;
}

test("follows one index, retained while mounted", () => {
  const opened = mockSdk({ domainScope: createDomainScope() });
  const view = renderHook(() => useDocumentIndex("calendar"));
  const [indexes] = opened;
  expect(indexes?.retainCount()).toBe(1);
  const before = view.result.current;

  act(() => {
    indexes?.publish(
      "search",
      { indexedCount: 1, status: "ready", totalCount: 1 },
      { advance: true },
    );
  });
  expect(view.result.current).toBe(before);

  act(() => {
    indexes?.publish(
      "calendar",
      { indexedCount: 4, status: "ready", totalCount: 4 },
      { advance: true },
    );
  });
  expect(view.result.current).toEqual({
    revision: 1,
    state: { indexedCount: 4, status: "ready", totalCount: 4 },
  });

  view.unmount();
  expect(indexes?.retainCount()).toBe(0);
});

test("moves to a new scope's indexes, and reopens when the scope's sync coordinator is disposed", () => {
  const runtime = { domainScope: createDomainScope() };
  const opened = mockSdk(runtime);
  const view = renderHook(() => useDocumentIndex("search"));
  expect(opened).toHaveLength(1);

  runtime.domainScope = createDomainScope();
  view.rerender();
  expect(opened).toHaveLength(2);
  expect(opened[0]?.retainCount()).toBe(0);
  expect(opened[1]?.retainCount()).toBe(1);

  act(() => {
    getOrCreateDomainSyncCoordinator(runtime.domainScope).dispose();
  });
  expect(opened).toHaveLength(3);
  expect(opened[1]?.retainCount()).toBe(0);
  expect(opened[2]?.retainCount()).toBe(1);
});
