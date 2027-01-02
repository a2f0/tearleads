import { beforeEach, expect, test } from "bun:test";
import { fireEvent } from "@testing-library/react";
import { createIdentityManagerHostConfig } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { installPrintFrameStub } from "../../../../test/helpers/identity/printFrameTestKit";
import {
  confirmDisclosure,
  importTestSeedPhrase,
  renderRecoveryKeyView,
} from "../../../../test/helpers/identity/recoveryKeyTestKit";
import { isolateIdentityRuntime } from "../../../../test/helpers/identity/renderInIdentityRuntime";

const restores = isolateIdentityRuntime();
let printed: readonly Document[] = [];
beforeEach(() => {
  const frames = installPrintFrameStub();
  printed = frames.printed;
  restores.push(frames.restore, () => {
    for (const frame of document.querySelectorAll("iframe")) frame.remove();
  });
});

async function printSheet(
  view: Awaited<ReturnType<typeof renderRecoveryKeyView>>["view"],
) {
  await confirmDisclosure(view, "Print Recovery Key", "Print");
  expect(document.querySelectorAll("iframe")).toHaveLength(1);
}

test("printing the recovery key requires the acknowledgement phrase", async () => {
  const { seedPhrase, view } = await renderRecoveryKeyView(0x15);

  fireEvent.click(view.getByRole("button", { name: "Print Recovery Key" }));
  expect(
    view.getByRole("heading", { name: "Print recovery key" }),
  ).toBeTruthy();
  const confirmButton = view.getByRole("button", {
    name: "Print",
  }) as HTMLButtonElement;
  expect(confirmButton.disabled).toBe(true);

  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(printed).toHaveLength(0);

  await confirmDisclosure(view, "Print Recovery Key", "Print");

  expect(printed).toHaveLength(1);
  expect(
    Array.from(printed[0]?.querySelectorAll("ol li") ?? [], (word) =>
      word.textContent?.trim(),
    ).join(" "),
  ).toBe(seedPhrase);
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByText("Recovery key sent to print.")).toBeTruthy();
});

test("revoking the disclosure removes a sheet whose dialog never reported closing", async () => {
  const { view } = await renderRecoveryKeyView(0x17);

  await printSheet(view);

  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
  expect(document.querySelectorAll("iframe")).toHaveLength(0);
});

test("switching identities removes the previous identity's sheet", async () => {
  const { tearleads, view } = await renderRecoveryKeyView(0x18);
  await printSheet(view);

  await importTestSeedPhrase(tearleads, 0x19);
  expect(document.querySelectorAll("iframe")).toHaveLength(0);
});

test("closing Identity Manager removes a pending sheet", async () => {
  const { view } = await renderRecoveryKeyView(0x1a);
  await printSheet(view);

  view.unmount();
  expect(document.querySelectorAll("iframe")).toHaveLength(0);
});

test("a shell that cannot print offers no print control", async () => {
  const { view } = await renderRecoveryKeyView(
    0x16,
    createIdentityManagerHostConfig().withOverrides({ disablePrinting: true }),
  );

  expect(view.queryByRole("button", { name: "Print Recovery Key" })).toBeNull();
  expect(
    view.getByRole("button", { name: "Download Recovery Key" }),
  ).toBeTruthy();
});
