import { expect } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import invariant from "invariant";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { useIdentityEngineClient } from "../../../src/providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../src/providers/sdk/TearleadsProvider";
import { usePaneSide } from "../../../src/shell/pane/dual-pane";
import { waitForAppTestRuntimeToSettle } from "../appRuntimeIdle";
import { listProxiedApiRequests } from "../msw/server";
import { waitForCondition } from "../waitForCondition";
import {
  getPaneRoot,
  getPaneUserId,
  interact,
  PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "./dualPaneCore";

export function CapturePeerRuntime({
  engineClients,
  runtimes,
}: {
  engineClients?: Partial<Record<"left" | "right", EngineClient | null>>;
  runtimes: Partial<Record<"left" | "right", Tearleads>>;
}) {
  const side = usePaneSide();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  useEffect(() => {
    runtimes[side] = tearleads;
    if (engineClients) {
      engineClients[side] = engineClient;
    }
  }, [engineClient, engineClients, runtimes, side, tearleads]);
  return null;
}

export async function renderSeededDemo(options?: {
  readonly children?: ReactNode;
}): Promise<{
  view: ReturnType<typeof renderDualPane>;
  leftPane: HTMLElement;
  rightPane: HTMLElement;
  leftRuntime: Tearleads;
  rightRuntime: Tearleads;
  leftEngineClient: EngineClient | null;
  rightEngineClient: EngineClient | null;
}> {
  const startIndex = listProxiedApiRequests().length;
  const runtimes: Partial<Record<"left" | "right", Tearleads>> = {};
  const engineClients: Partial<Record<"left" | "right", EngineClient | null>> =
    {};
  const view = renderDualPane({
    seedPeerIdentities: true,
    children: (
      <>
        <CapturePeerRuntime engineClients={engineClients} runtimes={runtimes} />
        {options?.children}
      </>
    ),
  });
  const leftPane = getPaneRoot(view, "left");
  const rightPane = getPaneRoot(view, "right");
  await waitForDualPaneProvisioning(leftPane, rightPane);
  const leftUserId = getPaneUserId(leftPane);
  const rightUserId = getPaneUserId(rightPane);
  // Both panes recover paged policies before writing their peer memberships
  // (PUT .../policy-commit) and binding each peer's roster profile document
  // (PUT /organizations/:personalOrgId/roster/:peerUserId), after which Peer 1
  // shares its personal root read-only with Peer 2 (POST /containers/:root/share).
  // Wait for every bootstrap write to land before draining follow-up sync so
  // DemoPeerBootstrap cannot fire mid-test on a retry timer.
  await waitForCondition(
    () => {
      const leftOrgId = runtimes.left?.session.defaultOrganizationId;
      const rightOrgId = runtimes.right?.session.defaultOrganizationId;
      const leftRootId = runtimes.left?.session.containerId;
      if (!leftOrgId || !rightOrgId || !leftRootId) {
        return false;
      }
      const requests = listProxiedApiRequests().slice(startIndex);
      const commits = requests.filter(
        (request) =>
          request.method === "PUT" &&
          request.status === 200 &&
          new URL(request.url).pathname.endsWith("/policy-commit"),
      ).length;
      const peerRosterPaths = new Set(
        requests
          .filter(
            (request) => request.method === "PUT" && request.status === 200,
          )
          .map((request) => new URL(request.url).pathname),
      );
      const rootShared = requests.some(
        (request) =>
          request.method === "POST" &&
          request.status === 200 &&
          new URL(request.url).pathname === `/containers/${leftRootId}/share`,
      );
      return (
        commits >= 2 &&
        peerRosterPaths.has(
          `/organizations/${leftOrgId}/roster/${rightUserId}`,
        ) &&
        peerRosterPaths.has(
          `/organizations/${rightOrgId}/roster/${leftUserId}`,
        ) &&
        rootShared
      );
    },
    "Demo peer bootstrap (roster and Peer 1 root share) did not finish.",
    30_000,
  );
  // Both seeded rosters trigger document and policy recovery in both panes.
  // Their paged authorization can exceed 30 seconds on a contended runner.
  await act(async () => {
    expect(
      await waitForAppTestRuntimeToSettle({
        apiQuietMs: 500,
        timeoutMs: PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
      }),
    ).toBe(true);
  });
  invariant(runtimes.left && runtimes.right, "Expected both peer runtimes.");
  return {
    view,
    leftPane,
    rightPane,
    leftRuntime: runtimes.left,
    rightRuntime: runtimes.right,
    leftEngineClient: engineClients.left ?? null,
    rightEngineClient: engineClients.right ?? null,
  };
}

export async function openMiniApp(
  pane: HTMLElement,
  name: "Notes" | "Contacts",
) {
  const count = pane.querySelectorAll(".window").length;
  await interact(() => {
    fireEvent.contextMenu(pane, { clientX: 160, clientY: 160 });
  });
  await interact(() => fireEvent.click(screen.getByRole("button", { name })));
  return waitFor(() => {
    const windows = pane.querySelectorAll<HTMLElement>(".window");
    expect(windows.length).toBeGreaterThan(count);
    const window = windows[windows.length - 1];
    invariant(window, `Expected ${name} window.`);
    return window;
  });
}

export async function typeMiniAppNote(window: HTMLElement, text: string) {
  const editor = await within(window).findByRole("textbox", {
    name: /Notes editor/u,
  });
  await waitFor(() => {
    expect(editor.hasAttribute("disabled")).toBe(false);
    expect(editor.hasAttribute("readonly")).toBe(false);
  });
  await interact(() => fireEvent.change(editor, { target: { value: text } }));
  await within(window).findByRole("button", { name: text });
}

async function openContactAction(window: HTMLElement, name: string) {
  await interact(() =>
    fireEvent.click(within(window).getByRole("menuitem", { name: "File" })),
  );
  const action = await within(window).findByRole("menuitem", { name });
  await waitFor(() => expect(action.hasAttribute("disabled")).toBe(false));
  await interact(() => fireEvent.click(action));
}

export async function importMiniAppContact(
  window: HTMLElement,
  identityLink: string,
) {
  await openContactAction(window, "Add by Identity Link");
  const input = await within(window).findByRole("textbox", {
    name: "Identity link",
  });
  await interact(() =>
    fireEvent.change(input, { target: { value: identityLink } }),
  );
  await interact(() =>
    fireEvent.click(
      within(window).getByRole("button", { name: "Verify and Add" }),
    ),
  );
  await within(window).findByRole("button", { name: "Edit" });
}

export async function createMiniAppContact(window: HTMLElement, title: string) {
  await openContactAction(window, "New Contact");
  const nickname = await within(window).findByRole("textbox", {
    name: "Nickname",
  });
  await interact(() =>
    fireEvent.change(nickname, { target: { value: title } }),
  );
  await interact(() =>
    fireEvent.click(within(window).getByRole("button", { name: "Create" })),
  );
  await within(window).findByRole("button", { name: "Edit" });
}

export async function editMiniAppContact(window: HTMLElement, title: string) {
  const edit = within(window).queryByRole("button", { name: "Edit" });
  if (edit) await interact(() => fireEvent.click(edit));
  const nickname = await within(window).findByRole("textbox", {
    name: "Nickname",
  });
  await interact(() =>
    fireEvent.change(nickname, { target: { value: title } }),
  );
  await interact(() => fireEvent.blur(nickname));
  await within(window).findByRole("button", { name: title });
}
