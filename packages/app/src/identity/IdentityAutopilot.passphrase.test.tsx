import { afterEach, expect, spyOn, test } from "bun:test";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { testEngineIdentityKeys } from "../../test/helpers/engine/testEngineIdentityKeys";
import {
  answerAccountNamePrompt,
  chooseNewIdentity,
  confirmRecoveryKeyBackup,
} from "../../test/helpers/identity/accountNamePrompt";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
} from "../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "a fresh device restores the original account from a pasted passphrase",
  async () => {
    useTestApiAppHandlers();
    const config = createTestHostConfig({
      autoProvisionIdentity: true,
      promptAccountName: true,
      // The restore opens the vault the original account's engine closed.
      reopenableEngineVaults: true,
    });
    using generate = spyOn(testEngineIdentityKeys, "create");
    const original = renderLifecyclePane(config);
    await chooseNewIdentity(original.pane);
    expect(generate).not.toHaveBeenCalled();
    await answerAccountNamePrompt(original.pane);
    await confirmRecoveryKeyBackup(original.pane);
    await waitFor(
      () => expect(original.sdk().session.snapshot.isAuthenticated).toBe(true),
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    const { signingFingerprint, seedPhrase } = original.sdk().identity.snapshot;
    const { userId } = original.sdk().session.snapshot;
    if (!seedPhrase || !signingFingerprint || !userId)
      throw new Error("Expected a registered identity");
    expect(generate).toHaveBeenCalledTimes(1);
    await unmountLifecyclePane(original);

    const device = renderLifecyclePane(config);
    const register = spyOn(device.sdk().session, "registerIdentity");
    const recovery = within(device.pane);
    fireEvent.click(
      await recovery.findByRole("button", { name: "Restore identity" }),
    );
    const phrase = () =>
      recovery.getByRole("textbox", { name: "Recovery passphrase" });
    const submit = () =>
      recovery.getByRole("button", { name: "Restore from passphrase" });
    expect(submit().hasAttribute("disabled")).toBe(true);
    fireEvent.change(phrase(), { target: { value: "invalid words" } });
    fireEvent.click(submit());
    await recovery.findByRole("alert");
    expect(device.sdk().identity.signingKeyPair).toBeNull();
    fireEvent.click(recovery.getByRole("button", { name: "Back" }));
    fireEvent.click(recovery.getByRole("button", { name: "Restore identity" }));
    expect((phrase() as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(phrase(), {
      target: { value: seedPhrase.split(" ").join("\n") },
    });
    fireEvent.click(submit());
    await waitFor(
      () => expect(device.sdk().session.snapshot.isAuthenticated).toBe(true),
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(device.sdk().identity.signingFingerprint).toBe(signingFingerprint);
    expect(device.sdk().session.snapshot.userId).toBe(userId);
    expect(register).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(1);
    await unmountLifecyclePane(device);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
);

test(
  "onboarding restores from a passphrase filled from the password manager",
  async () => {
    useTestApiAppHandlers();
    const passphrase = createIdentitySeedPhrase();
    const config = createTestHostConfig({
      autoProvisionIdentity: true,
      promptAccountName: true,
    }).withOverrides({
      createPasswordKeychain: () => ({
        pick: async () => passphrase,
        save: async () => "saved",
      }),
    });
    const device = renderLifecyclePane(config);
    const recovery = within(device.pane);
    fireEvent.click(
      await recovery.findByRole("button", { name: "Restore identity" }),
    );
    await act(async () => {
      fireEvent.click(
        recovery.getByRole("button", { name: "Use Saved Passphrase" }),
      );
    });
    const phrase = recovery.getByRole("textbox", {
      name: "Recovery passphrase",
    }) as HTMLTextAreaElement;
    await waitFor(() => expect(phrase.value).toBe(passphrase));
    fireEvent.click(
      recovery.getByRole("button", { name: "Restore from passphrase" }),
    );
    await waitFor(
      () => expect(device.sdk().identity.seedPhrase).toBe(passphrase),
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    await unmountLifecyclePane(device);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
