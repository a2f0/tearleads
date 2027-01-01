import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../test/helpers/deferred";
import { CalendarDeletePrompt } from "./CalendarDeletePrompt";

afterEach(cleanup);

function renderPrompt(onConfirm: () => Promise<boolean>) {
  const cancelled: string[] = [];
  const view = render(
    <CalendarDeletePrompt
      confirmLabel="Delete Series"
      heading="Delete this?"
      message="It cannot be undone."
      onCancel={() => cancelled.push("cancel")}
      onConfirm={onConfirm}
      renderChoices={(deleting) => <p>{deleting ? "busy" : "ready"}</p>}
    />,
  );
  return {
    cancelled,
    cancelButton: view.getByRole("button", { name: "Cancel" }),
    confirm: () =>
      fireEvent.click(view.getByRole("button", { name: /Delete Series/ })),
    view,
  };
}

test("asks with its heading and message, and starts on Cancel", () => {
  const { cancelButton, cancelled, view } = renderPrompt(async () => true);
  const dialog = view.getByRole("dialog", { name: "Delete this?" });
  const messageId = dialog.getAttribute("aria-describedby") ?? "";

  expect(document.getElementById(messageId)?.textContent).toBe(
    "It cannot be undone.",
  );
  expect(document.activeElement).toBe(cancelButton);
  fireEvent.click(cancelButton);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(cancelled).toEqual(["cancel", "cancel"]);
});

test("cannot be closed or confirmed again while it deletes", async () => {
  const deletion = createDeferred<boolean>();
  let confirmed = 0;
  const { cancelButton, cancelled, confirm, view } = renderPrompt(() => {
    confirmed += 1;
    return deletion.promise;
  });

  confirm();
  const form = view.container.ownerDocument.querySelector("form");
  if (!form) throw new Error("Expected the prompt's form.");
  fireEvent.submit(form);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.getByText("busy")).toBeTruthy();
  expect(cancelButton).toHaveProperty("disabled", true);
  expect(confirmed).toBe(1);
  expect(cancelled).toEqual([]);

  deletion.resolve(true);
  expect(await view.findByText("ready")).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});

test("says so when nothing was deleted, and can be tried again", async () => {
  const results = [false, true];
  const { confirm, view } = renderPrompt(async () => results.shift() ?? false);

  confirm();
  expect((await view.findByRole("alert")).textContent).toBe(
    "Could not delete event. Please try again.",
  );
  confirm();
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
  expect(results).toEqual([]);
});
