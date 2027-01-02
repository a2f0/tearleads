import { expect } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import type { ReactNode } from "react";
import { useIdentityEngineClient } from "../../../src/providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../src/providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../../../src/shell/pane/dual-pane";
import { settleAppTestRuntimeInAct } from "../appRuntimeIdle";
import { waitForPersonalBootstrap } from "../identity/waitForPersonalBootstrap";
import { listProxiedApiRequests, useTestApiAppHandlers } from "../msw/server";
import { organizationSwitcherOptions } from "../organizationSwitcherOptions";
import { requestPath } from "../pane/dualPaneRequestSummary";
import { waitForCondition } from "../waitForCondition";
import {
  DUAL_PANE_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  getPaneRoot,
  getPaneUserId,
  interact,
  POST_SHARE_NETWORK_IDLE_QUIET_MS,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  readPaneRecoveryKey,
  renderDualPane,
  renderSinglePane,
  restorePaneFromRecoveryKey,
  waitForDualPaneProvisioning,
  waitForSinglePaneProvisioning,
} from "./dualPaneCore";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "./dualPaneRecoveryKit";
import { openOrgManager } from "./dualPaneSharingKit";

interface AuthVerifyPayload {
  organizationId?: unknown;
  token?: unknown;
  userId?: unknown;
}

export function DualPaneSdkProbe({
  engineClients,
  sdks,
  trackLifecycle,
}: {
  readonly engineClients: Map<PaneSide, EngineClient | null>;
  readonly sdks: Map<PaneSide, Tearleads>;
  readonly trackLifecycle?: (client: EngineClient | null) => void;
}) {
  const side = usePaneSide();
  sdks.set(side, useTearleads());
  const engineClient = useIdentityEngineClient();
  trackLifecycle?.(engineClient);
  engineClients.set(side, engineClient);
  return null;
}

export function settleDualPaneSync(): Promise<boolean> {
  return settleAppTestRuntimeInAct({
    apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
    timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  });
}

/** Settles the app runtime, and fails if it stays busy. */
export async function expectAppRuntimeSettled(): Promise<void> {
  expect(
    await settleAppTestRuntimeInAct({ timeoutMs: DUAL_PANE_TEST_TIMEOUT_MS }),
  ).toBe(true);
}

/** Renders one pane over the test API, and provisions it. */
export async function provisionSinglePane(
  options?: Parameters<typeof useTestApiAppHandlers>[0],
): Promise<HTMLElement> {
  useTestApiAppHandlers(options);
  const pane = getPaneRoot(renderSinglePane(), "left");
  await waitForSinglePaneProvisioning(pane);
  return pane;
}

/**
 * Renders both panes over the test API, and provisions only the left one. The
 * right pane has no identity until the test gives it one.
 */
export async function provisionPrimaryPane(): Promise<{
  readonly primaryPane: HTMLElement;
  readonly secondaryPane: HTMLElement;
  readonly view: ReturnType<typeof renderDualPane>;
}> {
  useTestApiAppHandlers();
  const view = renderDualPane({ autoProvisionRight: false });
  const primaryPane = getPaneRoot(view, "left");
  const secondaryPane = getPaneRoot(view, "right");
  await waitForSinglePaneProvisioning(primaryPane);
  return { primaryPane, secondaryPane, view };
}

/**
 * Renders and provisions both panes using whatever MSW handlers the caller
 * already installed (use this when configuring custom `useTestApiAppHandlers`
 * options such as `holdRequest`).
 */
export async function provisionDualPanes(children?: ReactNode): Promise<{
  readonly leftPane: HTMLElement;
  readonly rightPane: HTMLElement;
}> {
  const view = renderDualPane(children !== undefined ? { children } : {});
  const leftPane = getPaneRoot(view, "left");
  const rightPane = getPaneRoot(view, "right");
  await waitForDualPaneProvisioning(leftPane, rightPane);
  await waitForPersonalBootstrap(2);
  return { leftPane, rightPane };
}

/**
 * Installs the default test API MSW handlers (`useTestApiAppHandlers()`), then
 * renders and provisions both panes.
 */
export function provisionDualPanesWithDefaultHandlers(
  children?: ReactNode,
): Promise<{
  readonly leftPane: HTMLElement;
  readonly rightPane: HTMLElement;
}> {
  useTestApiAppHandlers();
  return provisionDualPanes(children);
}

export async function restoreSameIdentityIntoBrowserPane(input: {
  readonly browserPane: HTMLElement;
  readonly founderUserId: string;
  readonly seedPane: HTMLElement;
  readonly timeoutMs?: number;
}): Promise<void> {
  const recoveryKey = await readPaneRecoveryKey(input.seedPane);
  await interact(() => {
    fireEvent.click(
      within(input.seedPane).getByRole("button", { name: "Close window" }),
    );
  });
  await restorePaneFromRecoveryKey(input.browserPane, recoveryKey);
  await waitForCondition(
    () => getPaneUserId(input.browserPane) === input.founderUserId,
    "Browser pane did not restore the founder identity.",
    input.timeoutMs ?? DUAL_PANE_TEST_TIMEOUT_MS,
  );
}

/**
 * Restores the primary pane's identity in the second pane by its recovery key,
 * then opens Org Manager there, which has to name the organization.
 */
export async function recoverSecondaryPaneFromPrimary(input: {
  readonly onAfterRestore?: () => void;
  readonly onBeforeRestore?: () => void;
  readonly organizationName: string;
  readonly primaryPane: HTMLElement;
  readonly primaryUserId: string;
  readonly secondaryPane: HTMLElement;
}): Promise<void> {
  const { organizationName, secondaryPane } = input;
  const recoveryKey = await downloadPaneRecoveryKey(input.primaryPane);
  await generatePaneKeyPairFromMenu(secondaryPane);
  input.onBeforeRestore?.();
  await restorePaneRecoveryKey(secondaryPane, recoveryKey);
  input.onAfterRestore?.();
  await waitForCondition(
    () => getPaneUserId(secondaryPane) === input.primaryUserId,
    "The second pane did not restore the primary identity.",
    DUAL_PANE_TEST_TIMEOUT_MS,
  );

  await openOrgManager(secondaryPane);
  await waitForCondition(
    () =>
      within(secondaryPane)
        .queryByRole("combobox", { name: "Organizations" })
        ?.textContent?.includes(organizationName) === true,
    `The recovered Org Manager did not show "${organizationName}".`,
    DUAL_PANE_TEST_TIMEOUT_MS,
  );
}

// Explorer renders each foreign org's roots under a level-2 section heading
// showing the org's decrypted name once resolved, or a generic "Shared with
// me" heading until then (`<div role="heading" aria-level="2" class="explorer-sidebar-section-label">`).
export function explorerSectionHeadings(pane: HTMLElement): string[] {
  return Array.from(
    pane.querySelectorAll(".explorer-sidebar-section-label"),
  ).map((element) => element.textContent?.trim() ?? "");
}

export function readVerifiedPaneSession(userId: string): {
  readonly authorization: string;
  readonly organizationId: string;
} {
  for (const request of listProxiedApiRequests()) {
    if (
      request.method !== "POST" ||
      requestPath(request.url) !== "/auth/verify" ||
      request.status !== 200
    ) {
      continue;
    }
    const body = JSON.parse(request.responseBody) as AuthVerifyPayload;
    if (
      body.userId === userId &&
      typeof body.token === "string" &&
      typeof body.organizationId === "string"
    ) {
      return {
        authorization: `Bearer ${body.token}`,
        organizationId: body.organizationId,
      };
    }
  }
  throw new Error(`No authenticated session found for ${userId}`);
}

export async function openForeignOrgOption(
  pane: HTMLElement,
): Promise<HTMLElement> {
  await openOrgManager(pane);
  const switcher = within(pane).getByRole("combobox", {
    name: "Organizations",
  });
  invariant(switcher instanceof HTMLButtonElement, "Expected org switcher.");
  await interact(() => {
    fireEvent.click(switcher);
  });
  return waitFor(() => {
    const options = organizationSwitcherOptions(pane);
    expect(options.length).toBeGreaterThanOrEqual(2);
    const option = options.find(
      (candidate) => candidate.getAttribute("aria-selected") === "false",
    );
    invariant(option, "Expected foreign organization option.");
    return option;
  });
}
