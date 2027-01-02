import { expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import {
  importTestSeedPhrase,
  testSeedPhrase,
} from "../../../test/helpers/identity/recoveryKeyTestKit";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../test/helpers/identity/renderInIdentityRuntime";
import { IdentityManager } from "./IdentityManager";

isolateIdentityRuntime();

test("identity manager exposes the recovery key for seed-backed identities", async () => {
  const { tearleads, view } = await renderInIdentityRuntime(
    <IdentityManager />,
  );

  fireEvent.click(view.getByRole("button", { name: "Recovery Key" }));

  expect(view.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Backup",
    "Recovery",
  ]);
  expect(
    view.getByRole("tab", { name: "Backup" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.queryByLabelText("Restore passphrase")).toBeNull();

  const seedPhrase = await importTestSeedPhrase(tearleads, 0xab);

  expect(
    await view.findByRole("button", { name: "View Recovery Key" }),
  ).toBeTruthy();
  // The passphrase stays off screen until the disclosure is acknowledged.
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  expect(
    await view.findByRole("button", { name: "Copy Recovery Key" }),
  ).toBeTruthy();
  expect(
    await view.findByRole("button", { name: "Download Recovery Key" }),
  ).toBeTruthy();
  expect(view.queryByText("Available")).toBeNull();
});

test("identity manager restores a recovery key from a typed passphrase", async () => {
  const { tearleads, view } = await renderInIdentityRuntime(
    <IdentityManager />,
  );

  fireEvent.click(view.getByRole("button", { name: "Recovery Key" }));
  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));

  const seedPhrase = testSeedPhrase(0xcd);
  const restoreInput = await view.findByLabelText("Restore passphrase");
  expect(
    view.getByRole("tab", { name: "Recovery" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.queryByRole("button", { name: "View Recovery Key" })).toBeNull();

  fireEvent.change(restoreInput, {
    target: {
      value: `\n${seedPhrase.toUpperCase().replaceAll(" ", "  ")}\n`,
    },
  });
  fireEvent.click(
    view.getByRole("button", { name: "Restore from Passphrase" }),
  );

  await waitFor(() => {
    expect(tearleads.identity.seedPhrase).toBe(seedPhrase);
  });
  // The key lands before the restore signs in, and leaving the Recovery tab
  // abandons a restore still under way: wait for it to finish first.
  expect(await view.findByText("Recovery key restored.")).toBeTruthy();
  // A restored key is a new key: it stays hidden until acknowledged.
  fireEvent.click(view.getByRole("tab", { name: "Backup" }));
  expect(
    await view.findByRole("button", { name: "View Recovery Key" }),
  ).toBeTruthy();
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  expect(view.getByText("Recovery key restored.")).toBeTruthy();
});
