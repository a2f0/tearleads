import { fireEvent, screen, within } from "@testing-library/react";
import { waitForCondition } from "../waitForCondition";
import { clickControl, clickWhenEnabled, getButton } from "./dualPaneControls";
import { interact } from "./dualPaneCore";

export async function createAdditionalOrganization(
  pane: HTMLElement,
  name: string,
) {
  await clickWhenEnabled(getButton(pane, "Organizations", "combobox"));
  await clickControl(getButton(pane, "New Organization"));

  const dialog = await screen.findByRole("dialog", {
    name: "New Organization",
  });
  await interact(() => {
    fireEvent.change(within(dialog).getByLabelText("Organization name"), {
      target: { value: name },
    });
  });
  await clickControl(getButton(dialog, "Create"));
  await waitForCondition(
    () => screen.queryByRole("dialog", { name: "New Organization" }) === null,
    () =>
      `Organization creation did not finish: ${dialog.textContent?.trim() ?? "unknown dialog state"}`,
    20_000,
  );
}
