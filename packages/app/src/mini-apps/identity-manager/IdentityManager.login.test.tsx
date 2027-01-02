import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../test/helpers/identity/renderInIdentityRuntime";
import { DEVICE_UNKNOWN_MESSAGE } from "../../identity/autoAuthentication";
import { IdentityManager } from "./IdentityManager";
import { DEVICE_REVOKE_NOT_CONFIRMED_MESSAGE } from "./sessions/buildLogoutSession";

isolateIdentityRuntime();

test("local-only identity can log in without a persisted user id", async () => {
  const { tearleads, view } = await renderInIdentityRuntime(
    <IdentityManager />,
  );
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
});

test("logged-out active sessions gate and perform login", async () => {
  const { tearleads, view } = await renderInIdentityRuntime(
    <IdentityManager />,
  );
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
  fireEvent.click(await view.findByRole("button", { name: "Add This Device" }));

  expect(await view.findByRole("table")).toBeTruthy();
  expect(
    view.queryByText("Log in to view and manage active sessions."),
  ).toBeNull();
});

test("signed-out Identity Manager renders unconfirmed device-revocation notice after paired log out", async () => {
  const { tearleads, view } = await renderInIdentityRuntime(
    <WindowMenuProvider>
      <WindowToolBar />
      <IdentityManager />
    </WindowMenuProvider>,
  );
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
});
