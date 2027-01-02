import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  createDocumentInExplorer,
  findEnabledTextbox,
  getReadRowText,
} from "../../../test/helpers/pane/documentRestart";
import {
  cleanupPaneTestEnvironment,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "Explorer edits the two eyes independently and displays the saved notation",
  async () => {
    const { panel, reopen } = await createDocumentInExplorer(
      "Eyeglass Prescription",
      "eyeglass-prescription-reopen",
    );

    for (const [name, value] of [
      ["Patient Name", "Alex Rivera"],
      ["Right (OD) Sphere", "+1.00"],
      ["Left (OS) Sphere", "PL"],
    ] as const) {
      const input = await findEnabledTextbox(panel, name);
      expect(input.getAttribute("spellcheck")).toBe("false");
      fireEvent.change(input, { target: { value } });
      await waitFor(() => expect(input.value).toBe(value));
    }
    fireEvent.click(panel.getByRole("button", { name: "Done" }));
    const restored = await reopen("Eyeglass Prescription Alex Rivera");
    await waitFor(() => {
      expect(getReadRowText(restored, "Right (OD) Sphere")).toContain("+1.00");
      expect(getReadRowText(restored, "Left (OS) Sphere")).toContain("PL");
    });
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
