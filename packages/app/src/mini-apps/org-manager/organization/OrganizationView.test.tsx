import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  type OrganizationDirectory,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import type { ContextType } from "react";
import { mockClipboardWrites } from "../../../../test/helpers/identityLinkResolverTestKit";
import { createMockEngineClient } from "../../../../test/helpers/mockEngineClient";
import { withPolicyHistoryRoute } from "../../../../test/helpers/org-manager/policyHistoryRoute";
import { installProfileEditorRuntime } from "../../../../test/helpers/org-manager/profileEditorHarness";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { OrgManagerContext } from "../../../stores/org-manager/OrgManagerProvider";
import { ORG_MANAGER_LABELS } from "../labels";
import { OrganizationView } from "./OrganizationView";

const RoutedOrganizationView = withPolicyHistoryRoute(OrganizationView);

let closeSdkHost = () => {};
beforeEach(() => {
  const sdk = createEngineRuntimeShell();
  sdk.network.setOnline(false);
  const restoreRuntime = installProfileEditorRuntime(sdk);
  const mockEngine = createMockEngineClient({
    dispatch: (cmd) => {
      if (cmd.method === "listDocuments") {
        return { documents: [], kind: "documents" };
      }
      return undefined;
    },
  });
  const engineSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);
  closeSdkHost = () => {
    engineSpy.mockRestore();
    restoreRuntime();
    sdk.dispose();
  };
});
afterEach(() => {
  cleanup();
  closeSdkHost();
});

const orgManagerActionsStub = {
  ensureOrganizationMetadataContainer: async () => null,
  ensureOrganizationProfileDocument: async () => null,
} as unknown as NonNullable<ContextType<typeof OrgManagerContext>>;

const adminDirectory = {
  currentUser: { isOrgAdmin: true },
  profileDocumentId: null,
} as OrganizationDirectory;

function organizationViewElement(
  props: Partial<Parameters<typeof RoutedOrganizationView>[0]> = {},
  actions = orgManagerActionsStub,
) {
  return (
    <OrgManagerContext.Provider value={actions}>
      <RoutedOrganizationView
        directory={null}
        groups={[]}
        memberGroupId={null}
        organizationId="organization-1"
        pending={true}
        policyHistory={null}
        policyHistoryPending={false}
        {...props}
      />
    </OrgManagerContext.Provider>
  );
}

function renderOrganizationView(
  props: Partial<Parameters<typeof RoutedOrganizationView>[0]> = {},
  actions = orgManagerActionsStub,
) {
  return render(organizationViewElement(props, actions));
}

test("organization detail tabs switch between profile and policy history", async () => {
  const view = renderOrganizationView();
  await act(async () => undefined);
  const tabs = view.getByRole("tablist", {
    name: ORG_MANAGER_LABELS.organizationDetailTabsLabel,
  });

  expect(
    within(tabs)
      .getByRole("tab", { name: ORG_MANAGER_LABELS.profile })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.getByRole("tabpanel").textContent).toContain(
    ORG_MANAGER_LABELS.loadingOrganizationProfile,
  );
  expect(
    view.queryByText(ORG_MANAGER_LABELS.policyHistoryUnavailable),
  ).toBeNull();

  fireEvent.click(
    within(tabs).getByRole("tab", { name: ORG_MANAGER_LABELS.policyHistory }),
  );
  expect(view.getByRole("tabpanel").textContent).toContain(
    ORG_MANAGER_LABELS.policyHistoryUnavailable,
  );
  expect(
    view
      .getByText(ORG_MANAGER_LABELS.loadingOrganizationProfile)
      .closest("[hidden]"),
  ).not.toBeNull();
});

test("returning to Profile reuses the created organization profile document", async () => {
  let ensureCount = 0;
  let metadataCount = 0;
  const actions = {
    ...orgManagerActionsStub,
    ensureOrganizationMetadataContainer: async () => {
      metadataCount += 1;
      return null;
    },
    ensureOrganizationProfileDocument: async () => {
      ensureCount += 1;
      return "profile-document-1";
    },
  } as NonNullable<ContextType<typeof OrgManagerContext>>;
  const view = renderOrganizationView(
    { directory: adminDirectory, pending: false },
    actions,
  );
  const tabs = view.getByRole("tablist", {
    name: ORG_MANAGER_LABELS.organizationDetailTabsLabel,
  });

  await waitFor(() => expect(metadataCount).toBe(1));
  expect(ensureCount).toBe(1);
  fireEvent.click(
    within(tabs).getByRole("tab", { name: ORG_MANAGER_LABELS.policyHistory }),
  );
  fireEvent.click(
    within(tabs).getByRole("tab", { name: ORG_MANAGER_LABELS.profile }),
  );

  await waitFor(() => expect(ensureCount).toBe(1));
});

test("a quick tab switch does not restart profile document creation", async () => {
  let ensureCount = 0;
  let resolveEnsure: (documentId: string) => void = () => undefined;
  const ensurePromise = new Promise<string>((resolve) => {
    resolveEnsure = resolve;
  });
  const actions = {
    ...orgManagerActionsStub,
    ensureOrganizationProfileDocument: () => {
      ensureCount += 1;
      return ensurePromise;
    },
  } as NonNullable<ContextType<typeof OrgManagerContext>>;
  const view = renderOrganizationView(
    { directory: adminDirectory, pending: false },
    actions,
  );
  const tabs = view.getByRole("tablist", {
    name: ORG_MANAGER_LABELS.organizationDetailTabsLabel,
  });

  fireEvent.click(
    within(tabs).getByRole("tab", { name: ORG_MANAGER_LABELS.policyHistory }),
  );
  fireEvent.click(
    within(tabs).getByRole("tab", { name: ORG_MANAGER_LABELS.profile }),
  );
  expect(ensureCount).toBe(1);

  await act(async () => resolveEnsure("profile-document-1"));
  expect(ensureCount).toBe(1);
});

test("changing organizations returns to the Profile tab", async () => {
  const view = renderOrganizationView();
  const tabs = view.getByRole("tablist", {
    name: ORG_MANAGER_LABELS.organizationDetailTabsLabel,
  });

  fireEvent.click(
    within(tabs).getByRole("tab", { name: ORG_MANAGER_LABELS.policyHistory }),
  );
  await act(async () => {
    view.rerender(
      organizationViewElement({ organizationId: "organization-2" }),
    );
  });

  expect(
    within(tabs)
      .getByRole("tab", { name: ORG_MANAGER_LABELS.profile })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.getByRole("tabpanel").textContent).toContain(
    ORG_MANAGER_LABELS.loadingOrganizationProfile,
  );
});

test("changing organizations starts a new profile document lookup", async () => {
  let ensureCount = 0;
  const actions = {
    ...orgManagerActionsStub,
    ensureOrganizationProfileDocument: async () => {
      ensureCount += 1;
      return null;
    },
  } as NonNullable<ContextType<typeof OrgManagerContext>>;
  const view = renderOrganizationView(
    { directory: adminDirectory, pending: false },
    actions,
  );
  await waitFor(() => expect(ensureCount).toBe(1));

  view.rerender(
    organizationViewElement(
      {
        directory: adminDirectory,
        organizationId: "organization-2",
        pending: false,
      },
      actions,
    ),
  );

  await waitFor(() => expect(ensureCount).toBe(2));
});

// The header shortens the ID, and a touch screen never shows the tooltip, so
// the copy button is the one way to reach the full ID. It is the shared icon
// button, which carries the standard control size.
test("the header copies the full organization ID behind the shortened value", async () => {
  const clipboard = mockClipboardWrites();
  try {
    const organizationId = "5b0c1e2a-7d4f-4c8e-9a31-6f2d8e4b7c90";
    const view = renderOrganizationView({ organizationId });
    await act(async () => undefined);

    expect(view.getByText("5b0c1e2a-7...4b7c90").title).toBe(organizationId);
    const copy = view.getByRole("button", {
      name: ORG_MANAGER_LABELS.copyOrganizationIdAction,
    });
    expect(copy.classList.contains("mini-app-icon-button")).toBe(true);
    fireEvent.click(copy);

    expect(clipboard.writes).toEqual([organizationId]);
    await waitFor(() => {
      expect(copy.getAttribute("title")).toBe("Copied to clipboard");
    });
  } finally {
    clipboard.restore();
  }
});
