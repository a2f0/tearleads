import { expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { confirmRecoveryKeyBackup } from "../../../../test/helpers/identity/accountNamePrompt";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../../test/helpers/identity/renderInIdentityRuntime";
import { IdentityManager } from "../IdentityManager";

isolateIdentityRuntime();

test("a key pair generated in Identity Manager waits for its backup agreement, even across a reopen", async () => {
  const { tearleads, view } = await renderInIdentityRuntime(
    <IdentityManager />,
  );
  fireEvent.click(view.getByRole("button", { name: "General" }));
  fireEvent.click(
    await view.findByRole("button", { name: "Generate Key Pair" }),
  );
  expect(
    (view.getByRole("button", { name: "Generating..." }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  await view.findByRole(
    "heading",
    { name: "Back up your recovery key" },
    { timeout: 10_000 },
  );
  expect(tearleads.identity.signingFingerprint).toBeTruthy();
  expect(view.queryByRole("button", { name: "General" })).toBeNull();

  // Closing and reopening the window does not skip the agreement.
  view.rerender(null);
  view.rerender(<IdentityManager />);
  await view.findByRole("heading", { name: "Back up your recovery key" });
  expect(
    view.queryByRole("button", { name: "QR Code for Recovery Key" }),
  ).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "View Recovery Key" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("textbox", { name: "Passphrase" })).toHaveProperty(
    "value",
    tearleads.identity.seedPhrase,
  );

  await confirmRecoveryKeyBackup(view.container);
  await waitFor(() =>
    expect(
      view.queryByRole("heading", { name: "Back up your recovery key" }),
    ).toBeNull(),
  );
  expect(view.getByRole("button", { name: "General" })).toBeTruthy();
});
