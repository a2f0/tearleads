import { afterEach, expect, mock, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { RECOVERY_KEY_BACKUP_AGREEMENT_LABEL } from "../../../../test/helpers/identity/accountNamePrompt";
import {
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
} from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { installPrintFrameStub } from "../../../../test/helpers/identity/printFrameTestKit";
import {
  ACKNOWLEDGEMENT_LABEL,
  cleanupRecoveryKeyTestEnvironment,
  installClipboardWriteMock,
} from "../../../../test/helpers/identity/recoveryKeyTestKit";
import type { PasswordKeychainEntry } from "../../../host/PasswordKeychain";
import { RecoveryKeyBackupConfirmation } from "./RecoveryKeyBackupConfirmation";
import {
  IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
  RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE,
  type RecoveryKeyBackupOption,
} from "./recoveryKeyDisclosure";

afterEach(async () => {
  await cleanupRecoveryKeyTestEnvironment();
  for (const frame of document.querySelectorAll("iframe")) frame.remove();
});

async function renderConfirmation({
  hostConfig = createIdentityManagerHostConfig(),
  options,
}: {
  readonly hostConfig?: ReturnType<typeof createIdentityManagerHostConfig>;
  readonly options?: readonly RecoveryKeyBackupOption[];
} = {}) {
  const onConfirm = mock(() => {});
  const sdk: { current: Tearleads | null } = { current: null };
  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(ready) => {
        sdk.current = ready;
      }}
    >
      <RecoveryKeyBackupConfirmation onConfirm={onConfirm} options={options} />
    </IdentityManagerTestRuntime>,
  );
  await waitFor(() => expect(sdk.current).not.toBeNull());
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x21),
  );
  await act(async () => {
    await sdk.current?.identity.importSeedPhrase(seedPhrase);
  });
  await view.findByRole("button", { name: "View Recovery Key" });
  return { onConfirm, seedPhrase, view };
}

test("continuing requires the exact agreement phrase", async () => {
  const { onConfirm, view } = await renderConfirmation();
  const agreement = view.getByLabelText(RECOVERY_KEY_BACKUP_AGREEMENT_LABEL);
  const proceed = view.getByRole("button", { name: "Continue" });

  expect(
    view.getByRole("heading", { name: "Back up your recovery key" }),
  ).toBeTruthy();
  expect(view.getByText(/decrypt your data and impersonate you/u)).toBeTruthy();
  expect(proceed.hasAttribute("disabled")).toBe(true);
  fireEvent.change(agreement, { target: { value: "i agree" } });
  expect(proceed.hasAttribute("disabled")).toBe(true);
  fireEvent.submit(proceed);
  expect(onConfirm).not.toHaveBeenCalled();

  fireEvent.change(agreement, { target: { value: "  I agree " } });
  expect(proceed.hasAttribute("disabled")).toBe(false);
  fireEvent.click(proceed);
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

test("onboarding backup omits QR code and runs every backup action without a confirmation modal", async () => {
  const save = mock(async (_entry: PasswordKeychainEntry) => "saved" as const);
  const hostConfig = createIdentityManagerHostConfig().withOverrides({
    createPasswordKeychain: () => ({ pick: async () => null, save }),
  });
  const writes = installClipboardWriteMock();
  const printFrames = installPrintFrameStub();
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  const downloaded = { blob: null as Blob | null };

  try {
    URL.createObjectURL = ((blob: Blob) => {
      downloaded.blob = blob;
      return "blob:tearleads-onboarding-backup-test";
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => undefined) as typeof URL.revokeObjectURL;
    HTMLAnchorElement.prototype.click = () => undefined;

    const { onConfirm, seedPhrase, view } = await renderConfirmation({
      hostConfig,
    });

    const menu = view.getByRole("list", { name: "Recovery key actions" });
    const labels = within(menu)
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(labels).toEqual(["View", "Print", "Download", "Save", "Copy"]);
    expect(
      view.queryByRole("button", { name: "QR Code for Recovery Key" }),
    ).toBeNull();
    expect(
      view.getByText("Choose View to show your recovery key here."),
    ).toBeTruthy();

    // View reveals immediately without opening a dialog.
    fireEvent.click(view.getByRole("button", { name: "View Recovery Key" }));
    expect(view.queryByRole("dialog")).toBeNull();
    expect(view.getByRole("textbox", { name: "Passphrase" })).toHaveProperty(
      "value",
      seedPhrase,
    );
    expect(view.getByText("Recovery key revealed.")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Hide Recovery Key" }));
    expect(view.queryByRole("textbox", { name: "Passphrase" })).toBeNull();

    // Print runs immediately without a dialog.
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Print Recovery Key" }));
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(printFrames.printed).toHaveLength(1);
    expect(view.getByText("Recovery key sent to print.")).toBeTruthy();

    // Download runs immediately without a dialog.
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: "Download Recovery Key" }),
      );
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(downloaded.blob).not.toBeNull();
    expect(await downloaded.blob?.text()).toContain(seedPhrase);
    expect(view.getByText("Recovery key downloaded.")).toBeTruthy();

    // Save to password manager runs immediately without a dialog.
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: "Save to Password Manager" }),
      );
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect(
      view.getByText("Recovery key saved to your password manager."),
    ).toBeTruthy();

    // Copy runs immediately without a dialog.
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Copy Recovery Key" }));
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([seedPhrase]);
    expect(view.getByText("Recovery key copied to clipboard.")).toBeTruthy();

    // Using the backup actions is not the agreement that the key is backed up.
    expect(onConfirm).not.toHaveBeenCalled();
  } finally {
    printFrames.restore();
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
});

test("custom options can enable QR code and per-action confirmation", async () => {
  const { seedPhrase, view } = await renderConfirmation({
    options: IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
  });

  expect(
    view.getByRole("button", { name: "QR Code for Recovery Key" }),
  ).toBeTruthy();
  expect(
    view.getByText("Choose View or QR Code to show your recovery key here."),
  ).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "View Recovery Key" }));
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
  });
  fireEvent.click(view.getByRole("button", { name: "Show Passphrase" }));

  expect(view.getByRole("textbox", { name: "Passphrase" })).toHaveProperty(
    "value",
    seedPhrase,
  );
});

test("QR-only custom options adapt the hidden-key placeholder", async () => {
  const sdk: { current: Tearleads | null } = { current: null };
  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={createIdentityManagerHostConfig()}
      onTearleadsReady={(ready) => {
        sdk.current = ready;
      }}
    >
      <RecoveryKeyBackupConfirmation
        onConfirm={() => {}}
        options={[{ action: "qr", requireConfirmation: false }]}
      />
    </IdentityManagerTestRuntime>,
  );
  await waitFor(() => expect(sdk.current).not.toBeNull());
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x22),
  );
  await act(async () => {
    await sdk.current?.identity.importSeedPhrase(seedPhrase);
  });
  await view.findByRole("button", { name: "QR Code for Recovery Key" });
  expect(
    view.getByText("Choose QR Code to show your recovery key here."),
  ).toBeTruthy();
});
