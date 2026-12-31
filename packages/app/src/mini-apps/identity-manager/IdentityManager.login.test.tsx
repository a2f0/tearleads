import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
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
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { DEVICE_UNKNOWN_MESSAGE } from "../../identity/autoAuthentication";
import { IdentityManager } from "./IdentityManager";
import { DEVICE_REVOKE_NOT_CONFIRMED_MESSAGE } from "./sessions/buildLogoutSession";

const TEST_HOST_CONFIG = createIdentityManagerHostConfig();

afterEach(cleanupIdentityManagerTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function mountIdentityManager(withToolbar = false) {
  const originalWebSocket = globalThis.WebSocket;
  const tearleadsRef: { current: Tearleads | null } = { current: null };
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={TEST_HOST_CONFIG}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      {withToolbar ? (
        <WindowMenuProvider>
          <WindowToolBar />
          <IdentityManager />
        </WindowMenuProvider>
      ) : (
        <IdentityManager />
      )}
    </IdentityManagerTestRuntime>,
  );
  await waitFor(() => {
    expect(tearleadsRef.current).toBeTruthy();
  });
  const tearleads = tearleadsRef.current;
  if (!tearleads) {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
    throw new Error("Expected Tearleads SDK to be available after render.");
  }
  return {
    restore: () => Reflect.set(globalThis, "WebSocket", originalWebSocket),
    tearleads,
    view,
  };
}

test("local-only identity can log in without a persisted user id", async () => {
  const { restore, tearleads, view } = await mountIdentityManager();
  try {
    fireEvent.click(view.getByRole("button", { name: "General" }));

    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: generateKemSeedAndKeyPair(),
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });

    expect(tearleads.session.userId).toBeNull();
    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(await view.findByRole("button", { name: "Login" })).toBeTruthy();
  } finally {
    restore();
  }
});

test("logged-out active sessions gate and perform login", async () => {
  const { restore, tearleads, view } = await mountIdentityManager();
  try {
    fireEvent.click(view.getByRole("button", { name: "Active Sessions" }));
    expect(view.queryByRole("button", { name: "Login" })).toBeNull();

    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: generateKemSeedAndKeyPair(),
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });

    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(
      view.getByText("Log in to view and manage active sessions."),
    ).toBeTruthy();
    expect(view.getByRole("button", { name: "Login" })).toBeTruthy();
    expect(view.queryByRole("table")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Login" }));

    // A fresh identity with no local device keys refuses silent enrollment and
    // prompts "Add This Device" before opening a session.
    expect(await view.findByText(DEVICE_UNKNOWN_MESSAGE)).toBeTruthy();
    fireEvent.click(
      await view.findByRole("button", { name: "Add This Device" }),
    );

    expect(await view.findByRole("table")).toBeTruthy();
    expect(
      view.queryByText("Log in to view and manage active sessions."),
    ).toBeNull();
  } finally {
    restore();
  }
});

test("signed-out Identity Manager renders unconfirmed device-revocation notice after paired log out", async () => {
  const { restore, tearleads, view } = await mountIdentityManager(true);
  try {
    const kem = generateKemSeedAndKeyPair();
    const signing = generateSigningSeedAndKeyPair();
    const fp = await toFingerprint(signing.signingPublicKey);
    await act(async () => {
      await tearleads.identity.setDeviceBackedIdentity({
        encapsulationPublicKey: kem.publicKey,
        signingFingerprint: fp,
        signingPublicKey: signing.signingPublicKey,
      });
      tearleads.session.setContext({
        authToken: "tok-paired",
        isAuthenticated: true,
        userId: "user-paired",
      });
    });

    fireEvent.click(view.getByRole("button", { name: "Active Sessions" }));
    const toolbar = view.getByRole("toolbar", { name: "Toolbar" });
    fireEvent.click(within(toolbar).getByRole("button", { name: "Log Out" }));
    const dialog = view.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Log Out" }));

    await waitFor(() => {
      expect(tearleads.session.isAuthenticated).toBe(false);
      expect(view.getByRole("alert").textContent).toBe(
        DEVICE_REVOKE_NOT_CONFIRMED_MESSAGE,
      );
    });

    // Signing back in clears the signed-out logout notice permanently, so a
    // later involuntary sign-out does not resurrect the stale notice.
    await act(async () => {
      tearleads.session.setContext({
        authToken: "tok-again",
        isAuthenticated: true,
        userId: "user-paired",
      });
    });
    expect(view.queryByRole("alert")).toBeNull();

    await act(async () => {
      tearleads.session.setContext({
        authToken: null,
        isAuthenticated: false,
      });
    });
    expect(view.queryByRole("alert")).toBeNull();
  } finally {
    restore();
  }
});
