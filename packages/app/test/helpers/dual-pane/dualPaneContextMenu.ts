import { expect } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { interact } from "./dualPaneCore";

/** Opens an Explorer item's context menu, and clicks one of its actions. */
export async function clickContextAction(item: HTMLElement, name: string) {
  await interact(() => {
    fireEvent.contextMenu(item.closest("tr") ?? item, {
      clientX: 220,
      clientY: 220,
    });
  });
  // Placement refreshes can remount the action while the menu is open.
  // Query and click in one turn so the click reaches the live button.
  await waitFor(() =>
    interact(() => {
      const menu = document.querySelector<HTMLElement>(".menu");
      invariant(menu, `Expected a context menu offering ${name}.`);
      const action = within(menu).getByRole("button", { name });
      expect(action.hasAttribute("disabled")).toBe(false);
      fireEvent.click(action);
    }),
  );
  expect(document.querySelector(".menu")).toBeNull();
}
