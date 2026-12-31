import { afterEach, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createMockEngineClient } from "../../../../test/helpers/engine/mockEngineClient";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import type { OrgManagerModel } from "../model/useOrgManagerModel";
import * as TwoFactorNotice from "../organization/OrganizationTwoFactorNotice";
import { OrgManagerFeedback } from "../organization/OrgManagerFeedback";

const NOT_REMOVED =
  "Removing Bob from Editors was not done, because the server refused it.";
/** Org Manager with an organization open, and nothing else to say about it. */
const MODEL = {
  canLoadAuthenticatedOrgData: false,
  error: null,
  organizationId: "org-1",
  orgSwitcher: { organizationsLoading: false },
} as unknown as OrgManagerModel;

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

/** Org Manager with the notices that the engine has, of which it can dismiss each. */
function open(
  notices: ReadonlyArray<ReturnType<typeof notice>>,
  canDismiss = () => true,
) {
  let held = notices;
  const show = () =>
    engine.emitSlice("sync-queues", {
      intents: [],
      notices: held,
      syncStatus: null,
    });
  const engine = createMockEngineClient({
    dispatch({ method, noticeId }) {
      if (method !== "dismissLocalSyncNotice") return undefined;
      if (!canDismiss()) throw new Error("The database is locked.");
      held = held.filter(({ id }) => id !== noticeId);
      show();
      return { kind: "localSyncNoticeDismissed", result: { dismissed: true } };
    },
  });
  const spies = [
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      engine.client,
    ),
    spyOn(TwoFactorNotice, "OrganizationTwoFactorNotice").mockReturnValue(null),
  ];
  restore = () => {
    for (const spy of spies) spy.mockRestore();
  };
  const view = render(<OrgManagerFeedback model={MODEL} />);
  act(show);
  return {
    ...view,
    /** The engine has these notices from now on. */
    replace(next: ReadonlyArray<ReturnType<typeof notice>>) {
      held = next;
      act(show);
    },
    openOrganization(organizationId: string) {
      view.rerender(
        <OrgManagerFeedback model={{ ...MODEL, organizationId }} />,
      );
    },
  };
}

test("a change of a group that was not made is shown until it is dismissed", async () => {
  const view = open([
    notice({ id: "removal", message: NOT_REMOVED }),
    notice({ id: "adding", message: "Adding Carol to Editors was not done." }),
  ]);
  fireEvent.click(await view.findByLabelText(`Dismiss: ${NOT_REMOVED}`));
  await waitFor(() => expect(view.queryByText(NOT_REMOVED)).toBeNull());
  expect(view.getByText("Adding Carol to Editors was not done.")).toBeTruthy();
});

test("a notice that cannot be dismissed stays, and Org Manager says why", async () => {
  let works = false;
  const removal = notice({ id: "removal", message: NOT_REMOVED });
  const view = open([removal], () => works);
  const dismiss = await view.findByLabelText(`Dismiss: ${NOT_REMOVED}`);
  fireEvent.click(dismiss);
  await view.findByText("The database is locked.");
  expect(view.getByText(NOT_REMOVED)).toBeTruthy();
  works = true;
  fireEvent.click(dismiss);
  await waitFor(() => expect(view.container.textContent).toBe(""));
});

test("why a notice was not dismissed is not said of another one", async () => {
  const removal = notice({ id: "removal", message: NOT_REMOVED });
  const adding = "Adding Carol to Editors was not done.";
  const elsewhere = notice({
    id: "adding",
    message: adding,
    organizationId: "org-2",
  });
  const view = open([removal, elsewhere], () => false);
  const why = "The database is locked.";
  fireEvent.click(await view.findByLabelText(`Dismiss: ${NOT_REMOVED}`));
  await view.findByText(why);

  view.openOrganization("org-2");
  await view.findByText(adding);
  expect(view.queryByText(why)).toBeNull();

  // Explorer has dismissed the notice, and another change was not made.
  view.openOrganization("org-1");
  view.replace([notice({ id: "later", message: adding })]);
  await view.findByText(adding);
  expect(view.queryByText(why)).toBeNull();
});

test("notices of another organization or about folders are not shown", async () => {
  const view = open([
    notice({ id: "1", message: NOT_REMOVED, organizationId: "org-2" }),
    notice({ id: "2", kind: "container_move_reverted", message: "Moved back" }),
  ]);
  await act(async () => {});
  expect(view.container.textContent).toBe("");
});
