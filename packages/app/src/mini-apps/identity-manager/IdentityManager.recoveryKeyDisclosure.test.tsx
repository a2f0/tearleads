import { expect, test } from "bun:test";
import { act, fireEvent } from "@testing-library/react";
import { useState } from "react";
import {
  holdClipboardWrites,
  recordClipboardWrites,
} from "../../../test/helpers/clipboard";
import { recordDownloads } from "../../../test/helpers/downloads";
import {
  ACKNOWLEDGEMENT_LABEL,
  acknowledgeDisclosure,
  confirmDisclosure,
  importTestSeedPhrase,
  renderRecoveryKeyView,
} from "../../../test/helpers/identity/recoveryKeyTestKit";
import { isolateIdentityRuntime } from "../../../test/helpers/identity/renderInIdentityRuntime";
import { RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE } from "../../components/identity/recovery-key/recoveryKeyDisclosure";
import { IdentityManagerRecoveryKeySection } from "./panels/IdentityManagerRecoveryKeySection";
import type { RecoveryKeyTab } from "./routes";

const restores = isolateIdentityRuntime();

/** Types the acknowledgement that shows the hidden key. */
async function showRecoveryKey(
  view: Awaited<ReturnType<typeof renderRecoveryKeyView>>["view"],
  seedPhrase: string,
) {
  await confirmDisclosure(view, "View Recovery Key", "Show Passphrase");
  expect(view.getByDisplayValue(seedPhrase)).toBeTruthy();
}

test("copying the recovery key requires the acknowledgement phrase", async () => {
  const writes = recordClipboardWrites(restores);
  const { seedPhrase, view } = await renderRecoveryKeyView(0xab);

  fireEvent.click(view.getByRole("button", { name: "Copy Recovery Key" }));

  const confirmButton = view.getByRole("button", {
    name: "Copy to Clipboard",
  }) as HTMLButtonElement;
  expect(view.getByText(/derives the private encryption keys/u)).toBeTruthy();
  expect(confirmButton.disabled).toBe(true);
  expect(writes).toEqual([]);

  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: "understood" },
  });
  expect(confirmButton.disabled).toBe(true);

  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
  });
  expect(confirmButton.disabled).toBe(false);

  await act(async () => {
    fireEvent.click(confirmButton);
  });

  expect(writes).toEqual([seedPhrase]);
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByText("Recovery key copied to clipboard.")).toBeTruthy();
});

test("cancelling the download acknowledgement exports nothing", async () => {
  const downloads = recordDownloads(restores);

  const { seedPhrase, view } = await renderRecoveryKeyView(0xef);

  fireEvent.click(view.getByRole("button", { name: "Download Recovery Key" }));
  expect(
    view.getByRole("heading", { name: "Download recovery key" }),
  ).toBeTruthy();
  expect(downloads).toEqual([]);

  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(downloads).toEqual([]);

  fireEvent.click(view.getByRole("button", { name: "Download Recovery Key" }));
  // The cancelled attempt must not leave its typed text behind.
  expect(
    (view.getByLabelText(ACKNOWLEDGEMENT_LABEL) as HTMLInputElement).value,
  ).toBe("");

  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Download File" }));
  });

  expect(await downloads[0]?.text()).toContain(seedPhrase);
  expect(view.getByText("Recovery key downloaded.")).toBeTruthy();
});

test("revealing the recovery key requires the acknowledgement phrase", async () => {
  const { seedPhrase, view } = await renderRecoveryKeyView(0x11);

  fireEvent.click(view.getByRole("button", { name: "View Recovery Key" }));

  const confirmButton = view.getByRole("button", {
    name: "Show Passphrase",
  }) as HTMLButtonElement;
  expect(confirmButton.disabled).toBe(true);
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();

  await showRecoveryKey(view, seedPhrase);
  expect(view.getByText("Recovery key revealed.")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Hide Recovery Key" }));
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  // The status must not keep claiming a key that is back off screen.
  expect(view.queryByText("Recovery key revealed.")).toBeNull();
});

test("leaving the Backup tab by a link hides a shown recovery key", async () => {
  let openTab: (tab: RecoveryKeyTab) => void = () => {};
  function LinkedRecoveryKey() {
    const [tab, setTab] = useState<RecoveryKeyTab>("backup");
    openTab = setTab;
    return (
      <IdentityManagerRecoveryKeySection activeTab={tab} selectTab={setTab} />
    );
  }
  const { seedPhrase, view } = await renderRecoveryKeyView(
    0x44,
    undefined,
    <LinkedRecoveryKey />,
  );
  await showRecoveryKey(view, seedPhrase);

  act(() => openTab("recovery"));
  expect(view.queryByText("Recovery key revealed.")).toBeNull();
  act(() => openTab("backup"));
  expect(view.getByRole("button", { name: "View Recovery Key" })).toBeTruthy();
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
});

test("switching identities revokes an existing reveal", async () => {
  const { seedPhrase, tearleads, view } = await renderRecoveryKeyView(0x22);

  await showRecoveryKey(view, seedPhrase);

  const nextSeedPhrase = await importTestSeedPhrase(tearleads, 0x33);

  // The incoming key must never render off the previous key's acknowledgement.
  expect(view.queryByDisplayValue(nextSeedPhrase)).toBeNull();
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  expect(view.getByRole("button", { name: "View Recovery Key" })).toBeTruthy();
  // Feedback about the outgoing key must not carry over either.
  expect(view.queryByText("Recovery key revealed.")).toBeNull();
});

test("returning to a previously revealed identity stays hidden", async () => {
  const { seedPhrase, tearleads, view } = await renderRecoveryKeyView(0x66);

  await showRecoveryKey(view, seedPhrase);

  await importTestSeedPhrase(tearleads, 0x77);
  await act(async () => {
    await tearleads.identity.importSeedPhrase(seedPhrase);
  });

  // The round trip must not restore the earlier acknowledgement.
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  expect(view.getByRole("button", { name: "View Recovery Key" })).toBeTruthy();
});

test("a copy landing after an identity switch reports nothing", async () => {
  const clipboard = holdClipboardWrites(restores);
  const { seedPhrase, tearleads, view } = await renderRecoveryKeyView(0x88);

  await confirmDisclosure(view, "Copy Recovery Key", "Copy to Clipboard");
  expect(clipboard.written).toEqual([seedPhrase]);

  await importTestSeedPhrase(tearleads, 0x99);
  await act(async () => {
    clipboard.settle();
  });

  // The write carried the previous identity's key, so the incoming identity
  // must not be told its own key reached the clipboard.
  expect(view.queryByText("Recovery key copied to clipboard.")).toBeNull();
  expect(clipboard.written).toEqual([seedPhrase]);
});

test("an acknowledgement cannot be moved to another disclosure", async () => {
  const writes = recordClipboardWrites(restores);
  const { view } = await renderRecoveryKeyView(0xaa);

  acknowledgeDisclosure(view, "Copy Recovery Key");

  // The dialog does not trap focus, so the action menu behind it stays reachable.
  fireEvent.click(view.getByRole("button", { name: "Download Recovery Key" }));

  expect(
    (view.getByRole("button", { name: "Download File" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (view.getByLabelText(ACKNOWLEDGEMENT_LABEL) as HTMLInputElement).value,
  ).toBe("");
  expect(writes).toEqual([]);
});

test("switching identities discards a pending acknowledgement", async () => {
  const { tearleads, view } = await renderRecoveryKeyView(0x44);

  acknowledgeDisclosure(view, "View Recovery Key");

  const nextSeedPhrase = await importTestSeedPhrase(tearleads, 0x55);

  // The dialog belonged to the previous identity; it cannot be spent here.
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByDisplayValue(nextSeedPhrase)).toBeNull();
});
