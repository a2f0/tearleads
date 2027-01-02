import { expect } from "bun:test";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE } from "../../../src/components/identity/recovery-key/recoveryKeyDisclosure";
import { flattenPaneStatusText } from "../pane/paneTestUtils";
import { waitForCondition } from "../waitForCondition";

/** Starts to disclose the recovery key, which asks for a typed acknowledgement. */
export async function acknowledgeRecoveryKeyDisclosure(
  identityManager: HTMLElement,
  action: "Download Recovery Key" | "View Recovery Key",
) {
  const manager = within(identityManager);
  fireEvent.click(manager.getByRole("button", { name: "Recovery Key" }));
  await act(async () => {
    fireEvent.click(manager.getByRole("button", { name: action }));
  });
  const acknowledgement = await manager.findByLabelText(
    `Type ${RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE} to continue`,
    { exact: false },
  );
  await act(async () => {
    fireEvent.change(acknowledgement, {
      target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
    });
  });
}

/** Wait for the restore action itself, not a transient identity/session pair. */
export async function restorePaneRecoveryKey(input: {
  readonly identityManager: HTMLElement;
  readonly pane: HTMLElement;
  readonly seedPhrase: string;
  readonly timeoutMs: number;
}) {
  const { identityManager, pane, seedPhrase, timeoutMs } = input;
  const previousRestores = within(pane).queryAllByText(
    /Recovery key restored$/u,
  ).length;
  fireEvent.click(
    within(identityManager).getByRole("button", { name: "Recovery Key" }),
  );
  fireEvent.click(
    within(identityManager).getByRole("tab", { name: "Recovery" }),
  );
  const restoreInput =
    within(identityManager).getByLabelText("Restore passphrase");
  // Keep the act environment active until asynchronous restore updates flush.
  await act(async () => {
    fireEvent.change(restoreInput, { target: { value: seedPhrase } });
  });
  await act(async () => {
    fireEvent.click(
      within(identityManager).getByRole("button", {
        name: "Restore from Passphrase",
      }),
    );
  });

  await waitForCondition(
    () =>
      within(pane).queryAllByText(/Recovery key restored$/u).length >
      previousRestores,
    "Recovery key restoration did not finish.",
    timeoutMs,
  );
  await waitFor(() => {
    expect(flattenPaneStatusText(pane)).toMatch(
      /(?:sqlite worker|SQLite Worker):\s*ready/,
    );
  });
}
