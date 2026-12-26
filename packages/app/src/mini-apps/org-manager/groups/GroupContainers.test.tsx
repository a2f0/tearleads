import { afterEach, expect, test } from "bun:test";
import type { OrganizationGroupContainer } from "@tearleads/client-sdk";
import { cleanup, render, within } from "@testing-library/react";
import { mockPhoneRoutedLayout } from "../../../../test/helpers/compactTableFold";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import { ORG_MANAGER_LABELS } from "../labels";
import { GroupContainers } from "./GroupContainers";

let restorePhoneLayout: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restorePhoneLayout?.();
  restorePhoneLayout = null;
  globalThis.localStorage.clear();
});

const container = {
  accessLevel: "write",
  containerDisplayName: "Roadmap",
  containerId: "550e8400-e29b-41d4-a716-446655440020",
  createdAt: "2026-05-20T12:00:00.000Z",
  depth: 1,
  isBuiltin: false,
  metadataAccessEpoch: 2,
  metadataAccessStateHash: "access-state-hash",
  metadataDocumentId: null,
  parentId: "550e8400-e29b-41d4-a716-446655440021",
  updatedAt: "2026-05-21T12:00:00.000Z",
} satisfies OrganizationGroupContainer;

test("org manager group containers use two-line summaries on phone layouts", () => {
  restorePhoneLayout = mockPhoneRoutedLayout();
  const view = render(<GroupContainers containers={[container]} />);
  const table = view.getByRole("table", {
    name: ORG_MANAGER_LABELS.directContainerLinks,
  });
  const [headerSummary, rowSummary] = Array.from(
    table.querySelectorAll<HTMLElement>(".mini-app-compact-table-lines"),
  );
  expect(headerSummary).toBeDefined();
  expect(rowSummary).toBeDefined();
  if (!headerSummary || !rowSummary) {
    throw new Error("Expected header and row compact summaries.");
  }

  const headerLines = headerSummary.querySelectorAll<HTMLElement>(
    ".mini-app-compact-table-line",
  );
  expect(headerLines).toHaveLength(2);
  expect(
    within(headerLines.item(0)).getByText(ORG_MANAGER_LABELS.container),
  ).toBeTruthy();
  expect(
    within(headerLines.item(1)).getByText(ORG_MANAGER_LABELS.access),
  ).toBeTruthy();
  expect(
    within(headerLines.item(1)).getByText(ORG_MANAGER_LABELS.updated),
  ).toBeTruthy();

  const rowLines = rowSummary.querySelectorAll<HTMLElement>(
    ".mini-app-compact-table-line",
  );
  expect(rowLines).toHaveLength(2);
  expect(
    Array.from(
      rowSummary.querySelectorAll(".mini-app-compact-table-field-label"),
      (label) => label.textContent?.trim(),
    ),
  ).toEqual(["Folder:", "Access:", "Updated:"]);
  expect(
    within(rowLines.item(0))
      .getByText(container.containerDisplayName)
      .getAttribute("title"),
  ).toBe(`${container.containerDisplayName} (${container.containerId})`);
  expect(
    within(rowLines.item(1)).getByText(ORG_MANAGER_LABELS.accessWrite),
  ).toBeTruthy();
  expect(
    within(rowLines.item(1))
      .getByText(formatMiniAppDate(container.updatedAt))
      .getAttribute("title"),
  ).toBe(container.updatedAt);
  expect(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.columns }),
  ).toBeTruthy();

  const frame = table.closest(".mini-app-table-frame");
  if (!(frame instanceof HTMLElement)) {
    throw new Error("Expected the group containers virtual table frame.");
  }
  expect(frame.classList.contains("mini-app-table-frame--two-line")).toBe(true);
  expect(frame.style.getPropertyValue("--mini-app-virtual-row-height")).toBe(
    "56px",
  );
});
