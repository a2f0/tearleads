import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  createDocumentInExplorer,
  fillTextbox,
} from "../../../test/helpers/pane/documentRestart";
import {
  cleanupPaneTestEnvironment,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/pane/paneTestUtils";

afterEach(async () => {
  cleanup();
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "Explorer keeps prescribed directions apart from a logged dose across a restart",
  async () => {
    const { panel, reopen } = await createDocumentInExplorer(
      "Medication",
      "medication-reopen",
    );

    for (const [name, value] of [
      ["Medication", "Lisinopril"],
      ["Strength", "10 mg"],
      ["Directions", "Take 1 tablet by mouth once daily"],
    ] as const) {
      await fillTextbox(panel, name, value);
    }

    fireEvent.click(panel.getByRole("button", { name: "Log Dose" }));
    const takenAt = panel.getByLabelText<HTMLInputElement>("New dose taken");
    expect(takenAt.getAttribute("type")).toBe("datetime-local");
    expect(takenAt.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u);
    fireEvent.change(takenAt, { target: { value: "2026-07-16T08:30" } });
    fireEvent.change(panel.getByLabelText("New dose amount"), {
      target: { value: "Half tablet" },
    });
    fireEvent.change(panel.getByLabelText("New dose notes"), {
      target: { value: "Dizzy, halved" },
    });
    const save = panel.getByRole<HTMLButtonElement>("button", {
      name: "Save Dose",
    });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await panel.findByDisplayValue("Half tablet");
    fireEvent.click(panel.getByRole("button", { name: "Save" }));
    const restored = await reopen("Lisinopril 10 mg");
    await waitFor(() => {
      const log = restored.getByRole("table", { name: "Intake Log" });
      expect(log.textContent).toContain("2026-07-16 08:30");
      expect(log.textContent).toContain("Half tablet");
      // The logged half dose leaves the prescription's words as written.
      expect(
        restored.getByText("Take 1 tablet by mouth once daily"),
      ).toBeTruthy();
    });
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
