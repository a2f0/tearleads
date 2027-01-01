import { afterEach, expect, mock, test } from "bun:test";
import { createDomainScope } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { DisableRosterUserProgressDialog } from "./DisableRosterUserProgressDialog";
import { useRosterUserDisabling } from "./useRosterUserDisabling";

type Model = Parameters<typeof useRosterUserDisabling>[0];

afterEach(() => {
  cleanup();
});

function makeScope() {
  return {
    containerId: "root",
    domainScope: createDomainScope(),
    generation: {},
    organizationId: "org-a",
    signingFingerprint: "sig-alice",
    userId: "alice",
  };
}

/** Alice's roster, where disabling Bob runs until the test settles it. */
function renderRoster(options: { askedToLeave?: boolean } = {}) {
  const settled = Promise.withResolvers<void>();
  const disableRosterUser = mock((_userId: string) => settled.promise);
  let activeScope: ReturnType<typeof makeScope> | null = makeScope();

  function Roster() {
    const { disableRosterUser: disable, disabling } = useRosterUserDisabling({
      captureOperationScope: () => activeScope,
      contextMenuRosterUserAskedToLeave: options.askedToLeave ?? false,
      disableRosterUser,
      isOperationScopeActive: (scope) => scope === activeScope,
    } satisfies Model);
    return (
      <>
        <button onClick={() => disable("bob")} type="button">
          Disable Bob
        </button>
        <DisableRosterUserProgressDialog disabling={disabling} />
      </>
    );
  }

  const view = render(<Roster />);
  const opener = view.getByRole("button", { name: "Disable Bob" });
  return {
    disable: () => {
      opener.focus();
      fireEvent.click(opener);
    },
    disableRosterUser,
    opener,
    setScope: (scope: typeof activeScope) => {
      activeScope = scope;
      view.rerender(<Roster />);
    },
    settle: () =>
      act(async () => {
        settled.resolve();
        await settled.promise;
      }),
  };
}

test("disabling a user covers the window until it settles", async () => {
  const roster = renderRoster();
  expect(screen.queryByRole("dialog")).toBeNull();

  roster.disable();

  expect(roster.disableRosterUser).toHaveBeenCalledWith("bob");
  const dialog = screen.getByRole("dialog", {
    name: ORG_MANAGER_BUSY_LABELS.disablingUser,
  });
  const status = screen.getByRole("status");
  expect(status.className).toBe("mini-app-modal-busy");
  expect(status.textContent).toContain(
    ORG_MANAGER_BUSY_LABELS.disablingUserDescription,
  );
  expect(document.activeElement === dialog).toBe(true);

  // A disable in flight cannot be cancelled.
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog") === dialog).toBe(true);

  await roster.settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === roster.opener).toBe(true);
});

test("approving a request to leave says so while it runs", () => {
  renderRoster({ askedToLeave: true }).disable();

  expect(
    screen.getByRole("dialog", {
      name: ORG_MANAGER_BUSY_LABELS.approvingLeaveRequest,
    }),
  ).toBeTruthy();
});

test("leaving the organization uncovers the window before the disable settles", async () => {
  const roster = renderRoster();
  roster.disable();
  expect(screen.queryByRole("dialog") === null).toBe(false);

  roster.setScope(makeScope());
  expect(screen.queryByRole("dialog")).toBeNull();
  await roster.settle();
});

test("nothing runs without a signed-in organization", () => {
  const roster = renderRoster();
  roster.setScope(null);

  roster.disable();

  expect(roster.disableRosterUser).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});
