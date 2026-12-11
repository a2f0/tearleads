import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { DisasterRecoverySeedSection } from "./DisasterRecoverySeedSection";

afterEach(() => {
  cleanup();
});

const CONFIRMATION =
  /I understand this records security incidents on this device/;

function renderSection(
  props: Partial<Parameters<typeof DisasterRecoverySeedSection>[0]> = {},
) {
  const onStart = mock(() => undefined);
  const view = render(
    <DisasterRecoverySeedSection
      blockedReason={null}
      canRun={true}
      isRunning={false}
      onStart={onStart}
      requiresConfirmation={true}
      {...props}
    />,
  );
  const button = view.getByRole("button", {
    name: "Seed Disaster Recovery",
  }) as HTMLButtonElement;
  return { button, onStart, view };
}

test("recording incidents waits for the confirmation where one is required", () => {
  const { button, onStart, view } = renderSection();
  expect(button.disabled).toBe(true);

  fireEvent.click(view.getByRole("checkbox", { name: CONFIRMATION }));
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(onStart).toHaveBeenCalledTimes(1);
});

test("the demo profile seeds without the confirmation", () => {
  const { button, view } = renderSection({ requiresConfirmation: false });
  expect(view.queryByRole("checkbox", { name: CONFIRMATION })).toBeNull();
  expect(button.disabled).toBe(false);
});

test("a blocked seed stays disabled after confirming and says why", () => {
  const { button, view } = renderSection({
    blockedReason: "Sign in to seed synced fixtures.",
    canRun: false,
  });
  fireEvent.click(view.getByRole("checkbox", { name: CONFIRMATION }));
  expect(button.disabled).toBe(true);
  expect(view.getByText("Sign in to seed synced fixtures.")).toBeTruthy();
});
