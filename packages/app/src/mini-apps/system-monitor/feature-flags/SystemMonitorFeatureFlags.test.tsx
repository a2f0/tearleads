import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { appFeatureFlagStorageKey } from "../../../providers/feature-flags/appFeatureFlags";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const BUILT_IN_SYSTEM_CONTAINERS_FEATURE_FLAG_KEY = appFeatureFlagStorageKey(
  "built-in-system-containers",
);
const DOCUMENT_EDIT_RANGES_FEATURE_FLAG_KEY = appFeatureFlagStorageKey(
  "document-edit-ranges",
);
const EXPLORER_HEADER_SYNC_INDICATOR_FEATURE_FLAG_KEY =
  appFeatureFlagStorageKey("explorer-header-sync-indicator");
const HIDE_ORG_MANAGER_SYSTEM_GRANTS_FEATURE_FLAG_KEY =
  appFeatureFlagStorageKey("hide-org-manager-system-grants");
const HIDE_TABLE_DIVIDER_LINES_FEATURE_FLAG_KEY = appFeatureFlagStorageKey(
  "hide-table-divider-lines",
);
const LINKED_DOCUMENT_ACTIVATION_CONTROLS_FEATURE_FLAG_KEY =
  appFeatureFlagStorageKey("linked-document-activation-controls");
const STRIPE_HOSTED_CHECKOUT_FEATURE_FLAG_KEY = appFeatureFlagStorageKey(
  "stripe-hosted-checkout",
);
const WORKSPACE_SWITCHER_FEATURE_FLAG_KEY =
  appFeatureFlagStorageKey("workspace-switcher");

async function clickWindowViewMenuItem(
  view: ReturnType<typeof renderPane>,
  name: string,
) {
  fireEvent.click(view.getByRole("menuitem", { name: "View" }));
  fireEvent.click(await view.findByRole("menuitem", { name }));
}

test("feature flags tab is developer-only and toggles app flags", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);
  await view.findByRole("tab", { name: "Logs" });
  expect(view.queryByRole("tab", { name: "Feature Flags" })).toBeNull();
  expect(
    globalThis.localStorage.getItem(
      BUILT_IN_SYSTEM_CONTAINERS_FEATURE_FLAG_KEY,
    ),
  ).toBeNull();
  expect(
    globalThis.localStorage.getItem(
      LINKED_DOCUMENT_ACTIVATION_CONTROLS_FEATURE_FLAG_KEY,
    ),
  ).toBeNull();

  await clickWindowViewMenuItem(view, "Enable Developer Mode");

  const featureFlagsTab = await view.findByRole("tab", {
    name: "Feature Flags",
  });
  fireEvent.click(featureFlagsTab);

  const builtInSystemContainersToggle = view.getByRole("switch", {
    name: "Show built-in system containers",
  }) as HTMLInputElement;
  const documentEditRangesToggle = view.getByRole("switch", {
    name: "Show document edit ranges",
  }) as HTMLInputElement;
  const explorerHeaderSyncIndicatorToggle = view.getByRole("switch", {
    name: "Show Explorer header sync indicator",
  }) as HTMLInputElement;
  const hideOrgManagerSystemGrantsToggle = view.getByRole("switch", {
    name: "Hide Org Manager system grants",
  }) as HTMLInputElement;
  const hideTableDividerLinesToggle = view.getByRole("switch", {
    name: "Hide table divider lines",
  }) as HTMLInputElement;
  const linkedDocumentActivationControlsToggle = view.getByRole("switch", {
    name: "Enable linked document activation controls",
  }) as HTMLInputElement;
  const stripeHostedCheckoutToggle = view.getByRole("switch", {
    name: "Show Pay on Stripe link",
  }) as HTMLInputElement;
  const workspaceSwitcherToggle = view.getByRole("switch", {
    name: "Show workspace switcher",
  }) as HTMLInputElement;
  expect(builtInSystemContainersToggle.checked).toBe(false);
  expect(documentEditRangesToggle.checked).toBe(false);
  expect(explorerHeaderSyncIndicatorToggle.checked).toBe(false);
  expect(hideOrgManagerSystemGrantsToggle.checked).toBe(true);
  expect(hideTableDividerLinesToggle.checked).toBe(false);
  expect(linkedDocumentActivationControlsToggle.checked).toBe(false);
  expect(stripeHostedCheckoutToggle.checked).toBe(false);
  expect(workspaceSwitcherToggle.checked).toBe(false);
  expect(view.getAllByText("Disabled")).toHaveLength(7);
  expect(view.getAllByText("Enabled")).toHaveLength(1);

  fireEvent.click(builtInSystemContainersToggle);

  await waitFor(() => {
    expect(builtInSystemContainersToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(
        BUILT_IN_SYSTEM_CONTAINERS_FEATURE_FLAG_KEY,
      ),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(2);
  });

  fireEvent.click(documentEditRangesToggle);

  await waitFor(() => {
    expect(documentEditRangesToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(DOCUMENT_EDIT_RANGES_FEATURE_FLAG_KEY),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(3);
  });

  fireEvent.click(explorerHeaderSyncIndicatorToggle);

  await waitFor(() => {
    expect(explorerHeaderSyncIndicatorToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(
        EXPLORER_HEADER_SYNC_INDICATOR_FEATURE_FLAG_KEY,
      ),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(4);
  });

  fireEvent.click(hideOrgManagerSystemGrantsToggle);

  await waitFor(() => {
    expect(hideOrgManagerSystemGrantsToggle.checked).toBe(false);
    expect(
      globalThis.localStorage.getItem(
        HIDE_ORG_MANAGER_SYSTEM_GRANTS_FEATURE_FLAG_KEY,
      ),
    ).toBe("disabled");
    expect(view.getAllByText("Enabled")).toHaveLength(3);
  });

  fireEvent.click(hideTableDividerLinesToggle);

  await waitFor(() => {
    expect(hideTableDividerLinesToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(
        HIDE_TABLE_DIVIDER_LINES_FEATURE_FLAG_KEY,
      ),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(4);
  });

  fireEvent.click(linkedDocumentActivationControlsToggle);

  await waitFor(() => {
    expect(linkedDocumentActivationControlsToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(
        LINKED_DOCUMENT_ACTIVATION_CONTROLS_FEATURE_FLAG_KEY,
      ),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(5);
  });

  fireEvent.click(stripeHostedCheckoutToggle);

  await waitFor(() => {
    expect(stripeHostedCheckoutToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(STRIPE_HOSTED_CHECKOUT_FEATURE_FLAG_KEY),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(6);
  });

  fireEvent.click(workspaceSwitcherToggle);

  await waitFor(() => {
    expect(workspaceSwitcherToggle.checked).toBe(true);
    expect(
      globalThis.localStorage.getItem(WORKSPACE_SWITCHER_FEATURE_FLAG_KEY),
    ).toBe("enabled");
    expect(view.getAllByText("Enabled")).toHaveLength(7);
  });

  await clickWindowViewMenuItem(view, "Disable Developer Mode");

  expect(view.queryByRole("tab", { name: "Feature Flags" })).toBeNull();

  view.unmount();
});

test("Reset to Defaults forgets every flag's choice on this device", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);
  await view.findByRole("tab", { name: "Logs" });
  await clickWindowViewMenuItem(view, "Enable Developer Mode");
  fireEvent.click(await view.findByRole("tab", { name: "Feature Flags" }));

  const reset = view.getByRole("button", {
    name: "Reset to Defaults",
  }) as HTMLButtonElement;
  const hideTableDividerLinesToggle = view.getByRole("switch", {
    name: "Hide table divider lines",
  }) as HTMLInputElement;
  const hideOrgManagerSystemGrantsToggle = view.getByRole("switch", {
    name: "Hide Org Manager system grants",
  }) as HTMLInputElement;
  // Nothing to reset while every flag reads its default.
  expect(reset.disabled).toBe(true);

  fireEvent.click(hideTableDividerLinesToggle);
  fireEvent.click(hideOrgManagerSystemGrantsToggle);
  await waitFor(() => {
    expect(hideTableDividerLinesToggle.checked).toBe(true);
    expect(hideOrgManagerSystemGrantsToggle.checked).toBe(false);
    expect(reset.disabled).toBe(false);
  });

  fireEvent.click(reset);

  await waitFor(() => {
    expect(hideTableDividerLinesToggle.checked).toBe(false);
    expect(hideOrgManagerSystemGrantsToggle.checked).toBe(true);
    expect(reset.disabled).toBe(true);
  });
  expect(
    globalThis.localStorage.getItem(HIDE_TABLE_DIVIDER_LINES_FEATURE_FLAG_KEY),
  ).toBeNull();
  expect(
    globalThis.localStorage.getItem(
      HIDE_ORG_MANAGER_SYSTEM_GRANTS_FEATURE_FLAG_KEY,
    ),
  ).toBeNull();

  view.unmount();
});
