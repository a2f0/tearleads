import { expect, mock, test } from "bun:test";
import { act, fireEvent, within } from "@testing-library/react";
import { recordClipboardWrites } from "../../../../test/helpers/clipboard";
import { recordDownloads } from "../../../../test/helpers/downloads";
import { RECOVERY_KEY_BACKUP_AGREEMENT_LABEL } from "../../../../test/helpers/identity/accountNamePrompt";
import { createIdentityManagerHostConfig } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { installPrintFrameStub } from "../../../../test/helpers/identity/printFrameTestKit";
import {
  acknowledgeDisclosure,
  importTestSeedPhrase,
} from "../../../../test/helpers/identity/recoveryKeyTestKit";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../../test/helpers/identity/renderInIdentityRuntime";
import type { PasswordKeychainEntry } from "../../../host/PasswordKeychain";
import { RecoveryKeyBackupConfirmation } from "./RecoveryKeyBackupConfirmation";
import {
  IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
  type RecoveryKeyBackupOption,
} from "./recoveryKeyDisclosure";

const restores = isolateIdentityRuntime();

async function renderConfirmation({
  hostConfig,
  options,
}: {
  readonly hostConfig?: ReturnType<typeof createIdentityManagerHostConfig>;
  readonly options?: readonly RecoveryKeyBackupOption[];
} = {}) {
  const onConfirm = mock(() => {});
  const { tearleads, view } = await renderInIdentityRuntime(
    <RecoveryKeyBackupConfirmation onConfirm={onConfirm} options={options} />,
    hostConfig && { hostConfig },
  );
  const seedPhrase = await importTestSeedPhrase(tearleads, 0x21);
  await view.findByRole("list", { name: "Recovery key actions" });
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
  const writes = recordClipboardWrites(restores);
  const downloads = recordDownloads(restores);
  const printFrames = installPrintFrameStub();
  restores.push(printFrames.restore, () => {
    for (const frame of document.querySelectorAll("iframe")) frame.remove();
  });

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
  expect(await downloads[0]?.text()).toContain(seedPhrase);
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

  acknowledgeDisclosure(view, "View Recovery Key");
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Show Passphrase" }));

  expect(view.getByRole("textbox", { name: "Passphrase" })).toHaveProperty(
    "value",
    seedPhrase,
  );
});

test("QR-only custom options adapt the hidden-key placeholder", async () => {
  const { view } = await renderConfirmation({
    options: [{ action: "qr", requireConfirmation: false }],
  });
  expect(
    view.getByRole("button", { name: "QR Code for Recovery Key" }),
  ).toBeTruthy();
  expect(
    view.getByText("Choose QR Code to show your recovery key here."),
  ).toBeTruthy();
});
