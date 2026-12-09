import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DocumentSummary,
  type Tearleads,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { mergeDocumentSummary } from "./useDocumentSummaries";
import { useDocumentSummaryPrimer } from "./useDocumentSummaryPrimer";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

function makeSummary(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "container-1",
    documentId: "remote-1",
    documentKind: "note",
    id: "doc-1",
    title: "First Note",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

test("mergeDocumentSummary preserves array identity on unrelated-kind or identical updates", () => {
  const note = makeSummary();
  const initial: ReadonlyArray<DocumentSummary> = [note];

  // Unrelated kind not present in the current list must be a no-op.
  const contact = makeSummary({
    documentKind: "contact",
    id: "contact-1",
    title: "Alice",
  });
  expect(mergeDocumentSummary(initial, contact, "note")).toBe(initial);

  // Identical summary for an existing item must be a no-op.
  expect(mergeDocumentSummary(initial, makeSummary(), "note")).toBe(initial);

  // Updated title produces a new array with the updated summary.
  const updated = mergeDocumentSummary(
    initial,
    makeSummary({ title: "Renamed Note" }),
    "note",
  );
  expect(updated).not.toBe(initial);
  expect(updated[0]?.title).toBe("Renamed Note");

  // Re-typed existing item is removed from the kind-filtered list.
  const removed = mergeDocumentSummary(
    updated,
    makeSummary({ documentKind: "contact" }),
    "note",
  );
  expect(removed).toEqual([]);
});

test("useDocumentSummaryPrimer keeps callback identity across unrelated runtime snapshot rotations", () => {
  const domainScope = createDomainScope();
  const execSql = (async () => ({
    rows: [],
  })) as unknown as TearleadsProvider.RuntimeSnapshot["infra"]["execSql"];
  let runtime = {
    auth: {
      organizationId: "org-1",
      userId: "user-1",
    },
    infra: {
      dbStatus: "ready",
      execSql,
    },
    state: {
      domainScope,
      events: [],
    },
  } as unknown as TearleadsProvider.RuntimeSnapshot;
  const sdk = {
    containerContents: {
      documentLinks: () => ({}),
    },
    runtime: {
      input: () => runtime,
    },
  } as unknown as Tearleads;

  const runtimeSpy = spyOn(
    TearleadsProvider,
    "useTearleadsRuntime",
  ).mockImplementation(() => runtime);
  const sdkSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk);
  restorers.push(
    () => runtimeSpy.mockRestore(),
    () => sdkSpy.mockRestore(),
  );

  const view = renderHook(() => useDocumentSummaryPrimer());
  const firstPrimer = view.result.current;

  // Rotate runtime snapshot and state.events as happens on every WS event.
  runtime = {
    ...runtime,
    state: {
      ...runtime.state,
      events: [
        {
          containerIds: [],
          declarationId: "decl-1",
          type: "known_containers_ack",
        },
      ] as TearleadsProvider.RuntimeSnapshot["state"]["events"],
    },
  };
  view.rerender();
  expect(view.result.current).toBe(firstPrimer);

  // Changing organizationId rotates the primer so isCurrent checks the new org.
  runtime = {
    ...runtime,
    auth: {
      ...runtime.auth,
      organizationId: "org-2",
    },
  };
  view.rerender();
  expect(view.result.current).not.toBe(firstPrimer);
});
