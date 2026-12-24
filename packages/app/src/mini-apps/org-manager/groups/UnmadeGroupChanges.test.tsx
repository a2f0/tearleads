import { afterEach, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createMockEngineClient } from "../../../../test/helpers/mockEngineClient";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { UnmadeGroupChanges } from "./UnmadeGroupChanges";

const NOT_REMOVED =
  "Removing Bob from Editors was not done, because the server refused it.";

function notice(change: {
  readonly id: string;
  readonly kind?: string;
  readonly message: string;
  readonly organizationId?: string;
}) {
  return {
    createdAt: "2026-04-01T12:00:00.000Z",
    kind: "group_change_not_made",
    objectId: "group-1",
    organizationId: "org-1",
    refusalCode: "server_rejected",
    ...change,
  };
}

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
});

/** Org Manager with the notices that the engine has. */
function open(notices: ReadonlyArray<ReturnType<typeof notice>>) {
  let held = notices;
  const show = () =>
    engine.emitSlice("sync-queues", {
      intents: [],
      notices: held,
      syncStatus: null,
    });
  const engine = createMockEngineClient({
    dispatch(command) {
      if (command.method !== "dismissLocalSyncNotice") return undefined;
      held = held.filter(({ id }) => id !== command.noticeId);
      show();
      return { kind: "localSyncNoticeDismissed", result: { dismissed: true } };
    },
  });
  const client = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(engine.client);
  restore = () => client.mockRestore();
  const view = render(<UnmadeGroupChanges organizationId="org-1" />);
  act(show);
  return view;
}

test("a change of a group that was not made is shown until it is dismissed", async () => {
  const view = open([
    notice({ id: "removal", message: NOT_REMOVED }),
    notice({ id: "adding", message: "Adding Carol to Editors was not done." }),
  ]);
  const found = await view.findByText(NOT_REMOVED);
  const banner = found.closest(".mini-app-notice-banner");
  const dismiss = banner?.querySelector("button");
  if (!dismiss) throw new Error("no way to dismiss it");
  fireEvent.click(dismiss);
  await waitFor(() => expect(view.queryByText(NOT_REMOVED)).toBeNull());
  expect(view.getByText("Adding Carol to Editors was not done.")).toBeTruthy();
});

test("notices of another organization or about folders are not shown", async () => {
  const view = open([
    notice({ id: "1", message: NOT_REMOVED, organizationId: "org-2" }),
    notice({ id: "2", kind: "container_move_reverted", message: "Moved back" }),
  ]);
  await act(async () => {});
  expect(view.container.textContent).toBe("");
});
