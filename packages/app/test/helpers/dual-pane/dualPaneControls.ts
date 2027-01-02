import { expect } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { interact } from "./dualPaneCore";

/** The control with this name in `scope`, for the roles drawn as a button. */
export function getButton(
  scope: HTMLElement,
  name: string,
  role: "button" | "combobox" = "button",
): HTMLButtonElement {
  const button = within(scope).getByRole(role, { name });
  invariant(
    button instanceof HTMLButtonElement,
    `Expected "${name}" to be a button.`,
  );
  return button;
}

export async function clickControl(control: HTMLElement): Promise<void> {
  await interact(() => {
    fireEvent.click(control);
  });
}

export async function waitUntilEnabled(
  control: HTMLButtonElement | HTMLInputElement,
): Promise<void> {
  await waitFor(() => {
    expect(control.disabled).toBe(false);
  });
}

export async function clickWhenEnabled(
  button: HTMLButtonElement,
): Promise<void> {
  await waitUntilEnabled(button);
  await clickControl(button);
}

/** Replaces the text of an input once it can be edited. */
export async function fillWhenEnabled(
  input: HTMLElement,
  value: string,
): Promise<void> {
  invariant(input instanceof HTMLInputElement, "Expected a text input.");
  await waitUntilEnabled(input);
  await interact(() => {
    fireEvent.change(input, { target: { value } });
  });
}
