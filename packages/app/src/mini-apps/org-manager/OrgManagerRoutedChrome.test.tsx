import { afterEach, expect, test } from "bun:test";
import {
  useWindowTitleBarActions,
  WindowMenuProvider,
  WindowToolBar,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { ORG_MANAGER_LABELS } from "./labels";
import { useOrgManagerRoutedChromeActions } from "./OrgManagerRoutedChrome";
import type { OrgManagerView } from "./routes";

afterEach(() => cleanup());

// The chrome hook, like its explorer/contacts peers, requires reference-stable
// callbacks — the toolbar re-registers whenever an action's onClick identity
// changes. Keep these at module scope so a harness re-render (which a context
// update triggers) does not hand the hook a fresh closure and loop forever.
const noop = () => undefined;

function OrgManagerRoutedChromeHarness({
  canCreateGroup = true,
  canImportRosterUser = true,
  canLoadAuthenticatedOrgData = true,
  loading = false,
  mutating = false,
  onBackFromGrantDetail = noop,
  onBackFromGroupDetail = noop,
  onBackFromRosterDetail = noop,
  onImportUser = noop,
  onNewGroup = noop,
  showGrantDetailBackAction = false,
  showGroupDetailBackAction = false,
  showRosterDetailBackAction = false,
  view,
}: {
  canCreateGroup?: boolean;
  canImportRosterUser?: boolean;
  canLoadAuthenticatedOrgData?: boolean;
  loading?: boolean;
  mutating?: boolean;
  onBackFromGrantDetail?: () => void;
  onBackFromGroupDetail?: () => void;
  onBackFromRosterDetail?: () => void;
  onImportUser?: () => void;
  onNewGroup?: () => void;
  showGrantDetailBackAction?: boolean;
  showGroupDetailBackAction?: boolean;
  showRosterDetailBackAction?: boolean;
  view: OrgManagerView;
}) {
  useOrgManagerRoutedChromeActions({
    canCreateGroup,
    canImportRosterUser,
    canLoadAuthenticatedOrgData,
    loading,
    mutating,
    onBackFromGrantDetail,
    onBackFromGroupDetail,
    onBackFromRosterDetail,
    openCreateGroupDialog: onNewGroup,
    openImportUserDialog: onImportUser,
    showGrantDetailBackAction,
    showGroupDetailBackAction,
    showRosterDetailBackAction,
    view,
  });

  return <WindowToolBar />;
}

type HarnessProps = ComponentProps<typeof OrgManagerRoutedChromeHarness>;

function renderChrome(ui: Parameters<typeof render>[0]) {
  return render(<WindowMenuProvider>{ui}</WindowMenuProvider>);
}

async function expectDisabledButton(
  props: HarnessProps,
  buttonName: string,
): Promise<void> {
  const view = renderChrome(<OrgManagerRoutedChromeHarness {...props} />);
  await waitFor(() => {
    expect(
      (view.getByRole("button", { name: buttonName }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
}

test.each([
  {
    actionLabel: ORG_MANAGER_LABELS.newGroupAction,
    expectedCall: "new-group",
    hiddenLabel: ORG_MANAGER_LABELS.importUserAction,
    routeView: "groups" as const,
  },
  {
    actionLabel: ORG_MANAGER_LABELS.importUserAction,
    expectedCall: "import",
    hiddenLabel: ORG_MANAGER_LABELS.newGroupAction,
    routeView: "directory" as const,
  },
])(
  "$routeView route exposes only its route toolbar action",
  async ({ actionLabel, expectedCall, hiddenLabel, routeView }) => {
    const invoked: string[] = [];
    const view = renderChrome(
      <OrgManagerRoutedChromeHarness
        onImportUser={() => invoked.push("import")}
        onNewGroup={() => invoked.push("new-group")}
        view={routeView}
      />,
    );

    await waitFor(() => {
      expect(view.getByRole("button", { name: actionLabel })).toBeTruthy();
    });
    expect(view.queryByRole("button", { name: hiddenLabel })).toBeNull();

    fireEvent.click(view.getByRole("button", { name: actionLabel }));
    expect(invoked).toEqual([expectedCall]);
  },
);

test.each([
  {
    label: "roster",
    props: (onBack: () => void): HarnessProps => ({
      onBackFromRosterDetail: onBack,
      showRosterDetailBackAction: true,
      view: "directory",
    }),
  },
  {
    label: "group",
    props: (onBack: () => void): HarnessProps => ({
      onBackFromGroupDetail: onBack,
      showGroupDetailBackAction: true,
      view: "groups",
    }),
  },
  {
    label: "grant",
    props: (onBack: () => void): HarnessProps => ({
      onBackFromGrantDetail: onBack,
      showGrantDetailBackAction: true,
      view: "grants",
    }),
  },
])("$label detail exposes a Back chrome action", async ({ props }) => {
  const invoked: string[] = [];
  const view = renderChrome(
    <OrgManagerRoutedChromeHarness {...props(() => invoked.push("back"))} />,
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: ORG_MANAGER_LABELS.back }),
    ).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: ORG_MANAGER_LABELS.back }));
  expect(invoked).toEqual(["back"]);
});

test("action-less routes reserve a blank toolbar row", async () => {
  const view = renderChrome(<OrgManagerRoutedChromeHarness view="billing" />);

  await waitFor(() => {
    expect(view.container.querySelector(".window-toolbar")).not.toBeNull();
  });
  expect(view.container.querySelector(".window-toolbar-button")).toBeNull();
});

test("actions stay disabled while a mutation is in flight", async () => {
  await expectDisabledButton(
    { mutating: true, view: "groups" },
    ORG_MANAGER_LABELS.newGroupAction,
  );
});

test("New Group is disabled without create permission", async () => {
  await expectDisabledButton(
    { canCreateGroup: false, view: "groups" },
    ORG_MANAGER_LABELS.newGroupAction,
  );
});

test("Import User is disabled without import permission or while loading", async () => {
  await expectDisabledButton(
    { canImportRosterUser: false, view: "directory" },
    ORG_MANAGER_LABELS.importUserAction,
  );
  cleanup();
  await expectDisabledButton(
    { loading: true, view: "directory" },
    ORG_MANAGER_LABELS.importUserAction,
  );
});

test("withholds the toolbar entirely until org data can load", () => {
  const view = renderChrome(
    <OrgManagerRoutedChromeHarness
      canLoadAuthenticatedOrgData={false}
      view="groups"
    />,
  );

  // The reservation and the route action are both gated on
  // canLoadAuthenticatedOrgData, so the pre-auth "authenticate" hint carries no
  // toolbar at all rather than a lone empty bar or a stray disabled button.
  expect(
    view.queryByRole("button", { name: ORG_MANAGER_LABELS.newGroupAction }),
  ).toBeNull();
  expect(view.container.querySelector(".window-toolbar")).toBeNull();
});

test("drops the toolbar again when authenticated org data stops loading", async () => {
  function Harness({ canLoad }: { canLoad: boolean }) {
    return (
      <WindowMenuProvider>
        <OrgManagerRoutedChromeHarness
          canLoadAuthenticatedOrgData={canLoad}
          view="groups"
        />
      </WindowMenuProvider>
    );
  }

  const view = render(<Harness canLoad />);
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: ORG_MANAGER_LABELS.newGroupAction }),
    ).toBeTruthy();
  });

  view.rerender(<Harness canLoad={false} />);
  await waitFor(() => {
    expect(view.container.querySelector(".window-toolbar")).toBeNull();
  });
});

test("keeps toolbar action registration stable when loading toggles without changing disabled state", async () => {
  let latestActions: ReturnType<typeof useWindowTitleBarActions> = [];
  function ActionsObserver() {
    latestActions = useWindowTitleBarActions();
    return null;
  }

  function Harness({ loading }: { loading: boolean }) {
    return (
      <WindowMenuProvider>
        <ActionsObserver />
        <OrgManagerRoutedChromeHarness
          canCreateGroup={false}
          loading={loading}
          view="groups"
        />
      </WindowMenuProvider>
    );
  }

  const view = render(<Harness loading={false} />);
  await waitFor(() => expect(latestActions).toHaveLength(1));
  const initialActions = latestActions;

  view.rerender(<Harness loading />);
  expect(latestActions).toBe(initialActions);
});
