import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MiniAppButton, MiniAppNoticeBanner } from "../MiniAppLayout";

afterEach(cleanup);

test("mini app notice banner renders tones, action buttons, and dismiss control", () => {
  const clicked: string[] = [];
  let dismissed = 0;
  const view = render(
    <MiniAppNoticeBanner
      actions={
        <MiniAppButton onClick={() => clicked.push("retry")}>
          Retry sync
        </MiniAppButton>
      }
      description="Changes are saved only on this device."
      dismissLabel="Dismiss"
      onDismiss={() => {
        dismissed += 1;
      }}
      title="Write access revoked"
      tone="warning"
    />,
  );

  const banner = view.getByRole("status");
  expect(banner.className).toContain("mini-app-notice-banner--warning");
  expect(view.getByText("Write access revoked")).toBeTruthy();
  expect(view.getByText("Changes are saved only on this device.")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Retry sync" }));
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  expect(clicked).toEqual(["retry"]);
  expect(dismissed).toBe(1);

  view.rerender(
    <MiniAppNoticeBanner
      description="Sync rejected this change."
      title="Sync problem"
      tone="error"
    />,
  );
  expect(view.getByRole("alert").className).toContain(
    "mini-app-notice-banner--error",
  );
});
