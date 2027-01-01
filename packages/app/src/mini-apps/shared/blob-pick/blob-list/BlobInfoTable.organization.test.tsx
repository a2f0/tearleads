import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  EXAMPLE_BLOB,
  makeBlobInfoTableProps,
} from "../../../../../test/helpers/explorer/blobListFixtures";
import { BlobInfoTable } from "./BlobInfoTable";

const STORAGE_KEY = "tearleads.blob-browser:hidden-columns:v3";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function renderTable(
  organizationId: string | null,
  organizationNamesById?: ReadonlyMap<string, string>,
) {
  return render(
    <BlobInfoTable
      {...makeBlobInfoTableProps({
        organizationNamesById,
        rows: [{ ...EXAMPLE_BLOB, organizationId }],
      })}
    />,
  );
}

test("organization is hidden by default and can be enabled", () => {
  const view = renderTable(
    "org-personal",
    new Map([["org-personal", "Personal"]]),
  );

  expect(view.queryByRole("columnheader", { name: "Organization" })).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Columns" }));
  const organizationToggle = view.getByRole("checkbox", {
    name: "Organization Off",
  });
  expect((organizationToggle as HTMLInputElement).checked).toBe(false);

  fireEvent.click(organizationToggle);

  expect(view.getByRole("columnheader", { name: "Organization" })).toBeTruthy();
  const organizationCell = view.getByText("Personal");
  expect(organizationCell.getAttribute("title")).toBe("org-personal");
});

test("organization cell falls back to its id and handles unknown attribution", () => {
  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify([]));
  const knownIdView = renderTable("org-custom");

  expect(knownIdView.getByText("org-custom")).toBeTruthy();

  cleanup();
  const unknownView = renderTable(null);
  const organizationHeader = unknownView.getByRole("columnheader", {
    name: "Organization",
  });
  const organizationColumnIndex = Array.from(
    organizationHeader.parentElement?.children ?? [],
  ).indexOf(organizationHeader);
  const row = unknownView.getByRole("button", { name: "blob-1" }).closest("tr");
  expect(row?.children[organizationColumnIndex]?.textContent).toBe("-");
});
