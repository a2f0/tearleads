import { afterEach, expect, spyOn, test } from "bun:test";
import type { Tearleads, UserSession } from "@tearleads/client-sdk";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../test/helpers/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import * as engineAuthActions from "@tearleads/client-sdk/engine-workflows";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE } from "../../components/shared/DestroyKeyPackageConfirmationDialog";
import { IdentityManager } from "./IdentityManager";

const ACTIVE_SESSION: UserSession = {
  createdAt: "2026-05-28T14:00:00.000Z",
  deviceId: null,
  id: "a".repeat(64),
  ipAddresses: ["198.51.100.10", "203.0.113.9"],
  isCurrent: true,
  lastActiveAt: "2026-05-28T14:05:00.000Z",
  lastActiveIp: "203.0.113.9",
  signingKeyFingerprint: "b".repeat(64),
};

const REMOTE_SESSION: UserSession = {
  createdAt: "2026-05-27T11:00:00.000Z",
  deviceId: null,
  id: "c".repeat(64),
  ipAddresses: ["192.0.2.44"],
  isCurrent: false,
  lastActiveAt: "2026-05-27T11:10:00.000Z",
  lastActiveIp: "192.0.2.44",
  signingKeyFingerprint: "d".repeat(64),
};

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function IdentityManagerWithToolbar() {
  return (
    <WindowMenuProvider>
      <WindowToolBar />
      <IdentityManager />
    </WindowMenuProvider>
  );
}

async function renderAuthenticatedIdentityManagerWithSessions(
  sessions: ReadonlyArray<UserSession>,
  section: "Active Sessions" | "General" = "Active Sessions",
) {
  const originalWebSocket = globalThis.WebSocket;
  const hostConfig = createIdentityManagerHostConfig();
  const tearleadsRef: { current: Tearleads | null } = { current: null };
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      <IdentityManagerWithToolbar />
    </IdentityManagerTestRuntime>,
  );

  await waitFor(() => {
    expect(tearleadsRef.current).toBeTruthy();
  });

  const tearleads = tearleadsRef.current;
  if (!tearleads) {
    throw new Error("Expected Tearleads SDK to be available after render.");
  }

  let currentSessions: ReadonlyArray<UserSession> = [...sessions];
  const engineListSessionsSpy = spyOn(
    engineAuthActions,
    "listEngineSessions",
  ).mockImplementation(async () => [...currentSessions]);
  const originalListSessions = tearleads.session.listSessions;
  spyOn(tearleads, "requestWebSocketTicket").mockResolvedValue(null);
  tearleads.session.listSessions = async () => [...currentSessions];
  await act(async () => {
    await tearleads.identity.setKeyPairs({
      encapsulationKeyPair: null,
      signingFingerprint: "b".repeat(64),
      signingKeyPair: generateSigningSeedAndKeyPair(),
    });
    tearleads.session.setContext({
      authToken: "test-token",
      containerId: "container-1",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    });
  });

  view.rerender(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      <IdentityManagerWithToolbar />
    </IdentityManagerTestRuntime>,
  );

  fireEvent.click(view.getByRole("button", { name: section }));

  await waitFor(() => {
    expect(
      section === "Active Sessions"
        ? view.getByRole("table")
        : view.getByRole("heading", { name: "Identity" }),
    ).toBeTruthy();
  });

  return {
    restore: () => {
      engineListSessionsSpy.mockRestore();
      tearleads.session.listSessions = originalListSessions;
      Reflect.set(globalThis, "WebSocket", originalWebSocket);
    },
    setSessions: (next: ReadonlyArray<UserSession>) => {
      currentSessions = [...next];
    },
    tearleads,
    view,
  };
}

function expectNoMainLandmark(view: ReturnType<typeof render>) {
  expect(view.container.querySelectorAll("main")).toHaveLength(0);
  expect(view.queryByRole("main")).toBeNull();
}

test("active sessions hide diagnostic columns by default and expose the columns menu", async () => {
  const { restore, view } =
    await renderAuthenticatedIdentityManagerWithSessions([ACTIVE_SESSION]);

  try {
    expectNoMainLandmark(view);
    const table = view.getByRole("table");
    expect(
      within(table).getByRole("columnheader", { name: "Last IP" }),
    ).toBeTruthy();
    expect(
      within(table).queryByRole("columnheader", { name: "IPs" }),
    ).toBeNull();
    expect(
      within(table).queryByRole("columnheader", { name: "Created" }),
    ).toBeNull();
    expect(
      within(table).queryByRole("columnheader", { name: "Signing Key" }),
    ).toBeNull();
    expect(
      within(table).queryByRole("columnheader", { name: "Session ID" }),
    ).toBeNull();
    expect(within(table).getByText("203.0.113.9")).toBeTruthy();
    expect(within(table).queryByText("198.51.100.10, +1")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Columns" }));

    const fullIpListToggle = view.getByRole("checkbox", {
      name: "Full IP List Off",
    });
    expect((fullIpListToggle as HTMLInputElement).checked).toBe(false);
    expect(
      (
        view.getByRole("checkbox", {
          name: "Created Off",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(
      (
        view.getByRole("checkbox", {
          name: "Signing Key Off",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(
      (
        view.getByRole("checkbox", {
          name: "Session ID Off",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);

    fireEvent.click(fullIpListToggle);

    expect(
      within(table).getByRole("columnheader", { name: "IPs" }),
    ).toBeTruthy();
    expect(within(table).getByText("198.51.100.10, +1")).toBeTruthy();
  } finally {
    restore();
  }
});

test("session rows open details and expose context menu actions", async () => {
  const { restore, tearleads, view } =
    await renderAuthenticatedIdentityManagerWithSessions([
      ACTIVE_SESSION,
      REMOTE_SESSION,
    ]);
  const originalDestroySession = tearleads.session.destroySession;
  const destroyedSessionIds: string[] = [];
  const engineRevokeSessionSpy = spyOn(
    engineAuthActions,
    "revokeEngineSession",
  ).mockImplementation(async (_client, sessionId) => {
    destroyedSessionIds.push(sessionId);
    return true;
  });

  try {
    tearleads.session.destroySession = async (sessionId) => {
      destroyedSessionIds.push(sessionId);
      return true;
    };
    const getMenuButton = (label: string) => {
      const button = view.getByText(label).closest("button");
      if (!(button instanceof HTMLButtonElement)) {
        throw new Error(`Expected menu button: ${label}`);
      }
      return button;
    };
    let table = view.getByRole("table");
    const getSessionRow = (text: string) => {
      const row = within(table).getByText(text).closest("tr");
      if (!(row instanceof HTMLTableRowElement)) {
        throw new Error(`Expected session row for: ${text}`);
      }
      return row;
    };

    fireEvent.click(within(table).getByText("203.0.113.9"));

    expect(view.getByText("Current Session")).toBeTruthy();
    const getDetailValue = (label: string) => {
      const valueButton = view.getByRole("button", {
        name: new RegExp(`Show full ${label}`),
      });
      if (!(valueButton instanceof HTMLButtonElement)) {
        throw new Error(`Expected ${label} disclosure`);
      }
      return valueButton;
    };
    const sessionIdValue = getDetailValue("Session ID");
    expect(sessionIdValue.textContent).toBe(ACTIVE_SESSION.id);
    expect(getDetailValue("Signing Key").textContent).toBe(
      ACTIVE_SESSION.signingKeyFingerprint,
    );
    expect(getDetailValue("Full IP List").textContent).toBe(
      "198.51.100.10, 203.0.113.9",
    );
    fireEvent.click(sessionIdValue);
    expect(sessionIdValue.getAttribute("aria-pressed")).toBe("true");
    expect(view.queryByText("Active Sessions")).toBeNull();
    expect(view.queryByText("Identity")).toBeNull();
    expect(view.queryByRole("button", { name: "Copy session ID" })).toBeNull();
    expect(view.queryByRole("button", { name: "Copy signing key" })).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Back" }));
    expect(view.queryByText("Current Session")).toBeNull();
    table = view.getByRole("table");

    const currentRow = getSessionRow("203.0.113.9");
    expect(
      within(currentRow).getByRole("button", {
        name: "Actions for Current session 203.0.113.9",
      }),
    ).toBeTruthy();
    expect(
      within(currentRow).queryByRole("button", { name: "Log Out" }),
    ).toBeNull();

    const remoteRow = getSessionRow("192.0.2.44");
    expect(
      within(remoteRow).queryByRole("button", { name: "Revoke" }),
    ).toBeNull();
    fireEvent.click(
      within(remoteRow).getByRole("button", {
        name: "Actions for Active session 192.0.2.44",
      }),
    );
    expect(view.queryByText("Active Session")).toBeNull();
    expect(destroyedSessionIds).toEqual([]);
    expect(view.queryByText("Active Session")).toBeNull();
    expect(remoteRow.getAttribute("aria-selected")).toBe("true");
    expect(view.baseElement.querySelectorAll(".menu-item-icon")).toHaveLength(
      2,
    );
    fireEvent.click(getMenuButton("Get Info"));

    expect(view.getByText("Active Session")).toBeTruthy();
    expect(getDetailValue("Session ID").textContent).toBe(REMOTE_SESSION.id);
    expect(view.queryByText("Active Sessions")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Back" }));
    table = view.getByRole("table");

    fireEvent.contextMenu(getSessionRow("192.0.2.44"), {
      clientX: 12,
      clientY: 34,
    });
    fireEvent.click(getMenuButton("Log Out Session"));

    await waitFor(() => {
      expect(destroyedSessionIds).toEqual([REMOTE_SESSION.id]);
    });
  } finally {
    engineRevokeSessionSpy.mockRestore();
    tearleads.session.destroySession = originalDestroySession;
    restore();
  }
});

test("current-session logout sits beside Refresh in the window toolbar", async () => {
  const { restore, view } =
    await renderAuthenticatedIdentityManagerWithSessions(
      [ACTIVE_SESSION],
      "General",
    );

  try {
    const identitySection = view
      .getByRole("heading", { name: "Identity" })
      .closest("section");
    if (!identitySection) {
      throw new Error("Expected the identity section.");
    }

    const toolbar = view.getByRole("toolbar", { name: "Toolbar" });
    expect(
      within(toolbar)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Log Out", "Refresh"]);
    expect(
      within(identitySection).queryByRole("button", { name: "Log Out" }),
    ).toBeNull();

    fireEvent.click(within(toolbar).getByRole("button", { name: "Log Out" }));

    const dialog = view.getByRole("dialog");
    expect(
      within(dialog).getByRole("button", { name: "Log Out" }),
    ).toBeTruthy();
  } finally {
    restore();
  }
});

test("toolbar logout stays hidden while signed out", async () => {
  const originalWebSocket = globalThis.WebSocket;
  const tearleadsRef: { current: Tearleads | null } = { current: null };

  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={createIdentityManagerHostConfig()}
        onTearleadsReady={(sdk) => {
          tearleadsRef.current = sdk;
        }}
      >
        <IdentityManagerWithToolbar />
      </IdentityManagerTestRuntime>,
    );

    fireEvent.click(view.getByRole("button", { name: "General" }));

    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Identity" })).toBeTruthy();
    });

    expect(view.queryByRole("button", { name: "Log Out" })).toBeNull();
    expectNoMainLandmark(view);
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("identity manager confirms before destroying a key package", async () => {
  const originalWebSocket = globalThis.WebSocket;
  const tearleadsRef: { current: Tearleads | null } = { current: null };

  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={createIdentityManagerHostConfig()}
        onTearleadsReady={(sdk) => {
          tearleadsRef.current = sdk;
        }}
      >
        <IdentityManagerWithToolbar />
      </IdentityManagerTestRuntime>,
    );

    await waitFor(() => {
      expect(tearleadsRef.current).toBeTruthy();
    });

    const tearleads = tearleadsRef.current;
    if (!tearleads) {
      throw new Error("Expected Tearleads SDK to be available after render.");
    }

    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });

    fireEvent.click(view.getByRole("button", { name: "General" }));

    const destroyRequestButton = await view.findByRole("button", {
      name: "Destroy Key Pair",
    });
    fireEvent.click(destroyRequestButton);

    expect(view.getByRole("dialog")).toBeTruthy();
    expect(view.getByText(/non-recoverable operation/u)).toBeTruthy();

    const destroyButton = view.getByRole("button", {
      name: "Destroy Key Package",
    }) as HTMLButtonElement;
    expect(destroyButton.disabled).toBe(true);

    fireEvent.change(view.getByLabelText(/Type Confirm delete to continue/u), {
      target: { value: DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE },
    });
    expect(destroyButton.disabled).toBe(false);

    fireEvent.click(destroyButton);

    await waitFor(() => {
      expect(view.getByText("No key pair")).toBeTruthy();
      expect(
        view.queryByRole("button", { name: "Destroy Key Pair" }),
      ).toBeNull();
    });
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("same-identity sign-in loads the current session list again", async () => {
  const { restore, setSessions, tearleads, view } =
    await renderAuthenticatedIdentityManagerWithSessions([ACTIVE_SESSION]);
  try {
    expect(view.getByText("203.0.113.9")).toBeTruthy();
    setSessions([REMOTE_SESSION]);
    await act(async () => {
      tearleads.session.setContext({
        authToken: "test-token",
        isAuthenticated: true,
      });
    });
    await waitFor(() => expect(view.getByText("192.0.2.44")).toBeTruthy(), {
      timeout: 1000,
    });
    expect(view.queryByText("203.0.113.9")).toBeNull();
  } finally {
    restore();
  }
});
