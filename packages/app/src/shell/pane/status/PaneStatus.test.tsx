import { afterEach, expect, spyOn, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { PaneStatus } from "./PaneStatus";
import * as SystemStatusSnapshot from "./useSystemStatusSnapshot";

const restores: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

function renderStatus(
  events: ReadonlyArray<SystemStatusSnapshot.SystemStatusEvent>,
  transparency: string | null = null,
) {
  const spy = spyOn(
    SystemStatusSnapshot,
    "useSystemStatusSnapshot",
  ).mockReturnValue({
    events,
    id: "db-1",
    network: "online",
    peerUserId: null,
    publicKey: "fp-1",
    session: "tok123...",
    sqliteWorker: "ready",
    transparency,
    userId: "user-1",
    ws: "connected",
  });
  restores.push(() => spy.mockRestore());
  return render(<PaneStatus />);
}

test("Status Events row shows a compact event count instead of duplicating event labels", () => {
  const empty = renderStatus([]);
  expect(
    empty.getByRole("rowheader", { name: "Events" }).nextSibling?.textContent,
  ).toBe("none");
  cleanup();

  const one = renderStatus([{ id: "1", label: "document_update_created" }]);
  expect(
    one.getByRole("rowheader", { name: "Events" }).nextSibling?.textContent,
  ).toBe("1 event");
  expect(one.queryByText("document_update_created")).toBeNull();
  cleanup();

  const many = renderStatus([
    { id: "1", label: "document_mutation_created" },
    { id: "2", label: "document_update_created" },
  ]);
  expect(
    many.getByRole("rowheader", { name: "Events" }).nextSibling?.textContent,
  ).toBe("2 events");
  expect(many.queryByText("document_mutation_created")).toBeNull();
  expect(many.queryByText("document_update_created")).toBeNull();
});

test("Status Transparency row appears only when transparency verification is enabled", () => {
  const disabled = renderStatus([], null);
  expect(
    disabled.queryByRole("rowheader", { name: "Transparency" }),
  ).toBeNull();
  cleanup();

  const degraded = renderStatus([], "degraded (1 log)");
  expect(
    degraded.getByRole("rowheader", { name: "Transparency" }).nextSibling
      ?.textContent,
  ).toBe("degraded (1 log)");
});
