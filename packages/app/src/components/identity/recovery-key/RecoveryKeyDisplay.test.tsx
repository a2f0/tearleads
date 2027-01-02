import { expect, test } from "bun:test";
import { act, fireEvent, within } from "@testing-library/react";
import { useState } from "react";
import {
  holdClipboardWrites,
  installClipboard,
  recordClipboardWrites,
} from "../../../../test/helpers/clipboard";
import { createIdentityManagerHostConfig } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import {
  confirmDisclosure,
  importTestSeedPhrase,
  renderRecoveryKeyView,
} from "../../../../test/helpers/identity/recoveryKeyTestKit";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../../test/helpers/identity/renderInIdentityRuntime";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { RecoveryKeyBackupControls } from "./RecoveryKeyBackupControls";
import type { RecoveryKeyBackupOption } from "./recoveryKeyDisclosure";
import { useRecoveryKeyDisclosure } from "./useRecoveryKeyDisclosure";

const restores = isolateIdentityRuntime();

/** A host with a password manager, so every action is offered. */
const WITH_KEYCHAIN = createIdentityManagerHostConfig().withOverrides({
  createPasswordKeychain: () => ({
    pick: async () => null,
    save: async () => "saved",
  }),
});

function actionRows(
  view: Awaited<ReturnType<typeof renderRecoveryKeyView>>["view"],
) {
  const menu = view.getByRole("list", { name: "Recovery key actions" });
  return {
    menu,
    rows: within(menu)
      .getAllByRole("listitem")
      .map((item) => within(item).getByRole("button")),
  };
}

test("the recovery key actions are a menu of labelled rows, one per line", async () => {
  const { view } = await renderRecoveryKeyView(0x51, WITH_KEYCHAIN);
  const { rows } = actionRows(view);

  expect(rows.map((row) => row.textContent)).toEqual([
    "View",
    "QR Code",
    "Print",
    "Download",
    "Save",
    "Copy",
  ]);
  const names = rows.map((row) => row.getAttribute("aria-label") ?? "");
  expect(names).toEqual([
    "View Recovery Key",
    "QR Code for Recovery Key",
    "Print Recovery Key",
    "Download Recovery Key",
    "Save to Password Manager",
    "Copy Recovery Key",
  ]);
  // Speech control says what a row reads, so each name starts with its label.
  for (const [index, row] of rows.entries()) {
    expect(names[index]?.startsWith(row.textContent ?? "\u0000")).toBe(true);
  }
  // Borderless menu rows, not framed buttons.
  for (const row of rows) {
    expect(row.classList.contains("mini-app-row--button")).toBe(true);
    expect(row.classList.contains("mini-app-button")).toBe(false);
  }
});

test("revealing swaps the row's label in place and shows the key below the menu", async () => {
  const { seedPhrase, view } = await renderRecoveryKeyView(0x52);
  const before = actionRows(view);

  await confirmDisclosure(view, "View Recovery Key", "Show Passphrase");

  const after = actionRows(view);
  expect(after.rows[0]?.textContent).toBe("Hide");
  expect(after.rows[0]?.getAttribute("aria-label")).toBe("Hide Recovery Key");
  expect(after.rows.length).toBe(before.rows.length);
  // The revealed passphrase comes after the menu, so no row moves under the
  // pointer when it appears.
  const passphrase = view.getByDisplayValue(seedPhrase);
  expect(
    after.menu.compareDocumentPosition(passphrase) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

function ConfigurableBackupHarness({
  options,
}: {
  readonly options: readonly RecoveryKeyBackupOption[];
}) {
  const { seedPhrase } = useIdentity();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const disclosure = useRecoveryKeyDisclosure(
    { setError, setStatus },
    true,
    options,
  );
  return (
    <>
      <RecoveryKeyBackupControls
        disclosure={disclosure}
        feedback={
          <>
            {error && <p role="alert">{error}</p>}
            {status && <p>{status}</p>}
          </>
        }
        seedPhrase={seedPhrase}
      />
      <button type="button" onClick={() => disclosure.requestDisclosure("qr")}>
        Trigger QR directly
      </button>
    </>
  );
}

async function renderConfigurableControls(
  options: readonly RecoveryKeyBackupOption[],
  entropyByte: number,
) {
  const { tearleads, view } = await renderInIdentityRuntime(
    <ConfigurableBackupHarness options={options} />,
    { hostConfig: WITH_KEYCHAIN },
  );
  const seedPhrase = await importTestSeedPhrase(tearleads, entropyByte);
  await view.findByRole("list", { name: "Recovery key actions" });
  return {
    rerenderOptions: (nextOptions: readonly RecoveryKeyBackupOption[]) =>
      view.rerender(<ConfigurableBackupHarness options={nextOptions} />),
    seedPhrase,
    view,
  };
}

test("backup controls follow the configured action list, order, and per-action confirmation", async () => {
  const writes = recordClipboardWrites(restores);
  const { seedPhrase, view } = await renderConfigurableControls(
    [
      { action: "copy", requireConfirmation: true },
      { action: "reveal", requireConfirmation: false },
      // Duplicate entry must be ignored in favor of the first occurrence.
      { action: "copy", requireConfirmation: false },
    ],
    0x53,
  );

  const { rows } = actionRows(view);
  expect(rows.map((row) => row.textContent)).toEqual(["Copy", "View"]);
  expect(
    view.queryByRole("button", { name: "QR Code for Recovery Key" }),
  ).toBeNull();

  // Unconfigured actions cannot be triggered directly.
  fireEvent.click(view.getByRole("button", { name: "Trigger QR directly" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();

  // Configured with confirmation: opens the dialog and waits for the phrase.
  fireEvent.click(view.getByRole("button", { name: "Copy Recovery Key" }));
  expect(view.getByRole("dialog")).toBeTruthy();
  expect(writes).toEqual([]);

  // Invoking an unconfirmed action runs immediately and dismisses the open dialog.
  fireEvent.click(view.getByRole("button", { name: "View Recovery Key" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByDisplayValue(seedPhrase)).toBeTruthy();

  // Confirming the gated action completes it as usual.
  await confirmDisclosure(view, "Copy Recovery Key", "Copy to Clipboard");
  expect(writes).toEqual([seedPhrase]);
});

test("removing a configured option revokes its revealed view and pending dialog", async () => {
  const { rerenderOptions, seedPhrase, view } =
    await renderConfigurableControls(
      [
        { action: "reveal", requireConfirmation: false },
        { action: "qr", requireConfirmation: true },
        { action: "copy", requireConfirmation: true },
      ],
      0x54,
    );

  fireEvent.click(view.getByRole("button", { name: "View Recovery Key" }));
  expect(view.getByDisplayValue(seedPhrase)).toBeTruthy();

  fireEvent.click(
    view.getByRole("button", { name: "QR Code for Recovery Key" }),
  );
  expect(view.getByRole("dialog")).toBeTruthy();

  // Dropping reveal and qr revokes both the revealed passphrase and the pending QR dialog.
  rerenderOptions([{ action: "copy", requireConfirmation: true }]);
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByText("Recovery key revealed.")).toBeNull();
  expect(actionRows(view).rows.map((row) => row.textContent)).toEqual(["Copy"]);
});

test("removing a configured option clears its lingering error and suppresses its in-flight completion", async () => {
  const { rerenderOptions, seedPhrase, view } =
    await renderConfigurableControls(
      [
        { action: "copy", requireConfirmation: false },
        { action: "reveal", requireConfirmation: false },
      ],
      0x55,
    );

  // Trigger a copy error when the clipboard is unavailable, then drop copy.
  installClipboard(restores, undefined);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Copy Recovery Key" }));
  });
  expect(view.getByRole("alert").textContent).toContain("clipboard");

  rerenderOptions([{ action: "reveal", requireConfirmation: false }]);
  expect(view.queryByRole("alert")).toBeNull();

  // Start an in-flight copy; dropping an unrelated action still lets copy report.
  const clipboard = holdClipboardWrites(restores);
  rerenderOptions([
    { action: "copy", requireConfirmation: false },
    { action: "reveal", requireConfirmation: false },
  ]);
  fireEvent.click(view.getByRole("button", { name: "Copy Recovery Key" }));
  expect(clipboard.written).toEqual([seedPhrase]);
  rerenderOptions([{ action: "copy", requireConfirmation: false }]);
  await act(async () => {
    clipboard.settle();
  });
  expect(view.getByText("Recovery key copied to clipboard.")).toBeTruthy();

  // Start another in-flight copy; dropping copy (even if re-added) suppresses it.
  rerenderOptions([
    { action: "copy", requireConfirmation: false },
    { action: "reveal", requireConfirmation: false },
  ]);
  fireEvent.click(view.getByRole("button", { name: "Copy Recovery Key" }));
  rerenderOptions([{ action: "reveal", requireConfirmation: false }]);
  rerenderOptions([
    { action: "copy", requireConfirmation: false },
    { action: "reveal", requireConfirmation: false },
  ]);
  await act(async () => {
    clipboard.settle();
  });
  expect(view.queryByText("Recovery key copied to clipboard.")).toBeNull();
});
