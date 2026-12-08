import { expect, type Locator, type Page } from "@playwright/test";
import {
  type DocumentExpectation,
  type EquipmentExpectation,
  seedExpectations,
  type TrackerExpectation,
} from "./continuity";
import { openDocumentImage } from "./documentImages";
import { assertImagesDecoded } from "./imageReadiness";

export async function openExplorerDocument(
  scope: Page | Locator,
  title: string,
): Promise<void> {
  const row = scope.locator(".explorer-item-row-button", { hasText: title });
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await row.click();
}

// Each detail screen starts from a fresh root Explorer view (routed runs
// reload `/app/explorer`; windowed runs open a new Explorer window).
export async function openExplorerFolderPath(
  scope: Page | Locator,
  folderPath: readonly string[],
  expectedChildTitle: string,
): Promise<void> {
  const page = "page" in scope ? scope.page() : scope;
  for (const folderName of folderPath) {
    const row = scope.locator(".explorer-item-row-button").filter({
      has: page.locator(".explorer-item-name").getByText(folderName, {
        exact: true,
      }),
    });
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    await row.click();
  }
  await expect(
    scope.locator(".explorer-item-row-button", { hasText: expectedChildTitle }),
  ).toHaveCount(1, { timeout: 30_000 });
}

export async function openExplorerFolder(
  scope: Page | Locator,
  folderName: string,
  expectedChildTitle: string,
): Promise<void> {
  await openExplorerFolderPath(scope, [folderName], expectedChildTitle);
}

function photoAlbumScreen() {
  const albumFolder = seedExpectations.photos.find(
    (photo) => photo.folder,
  )?.folder;
  if (!albumFolder) {
    throw new Error("Continuity has no family photo album folder.");
  }
  const albumPhotos = seedExpectations.photos.filter(
    (photo) => photo.folder === albumFolder,
  );
  return async (scope: Page | Locator) => {
    const first = albumPhotos[0];
    if (!first) throw new Error("Family photo album has no photos.");
    await openExplorerFolder(scope, albumFolder, first.title);
    for (const photo of albumPhotos) {
      await expect(
        scope.locator(".explorer-item-row-button", { hasText: photo.title }),
      ).toHaveCount(1, { timeout: 30_000 });
    }
  };
}

function photoDetail(expected: DocumentExpectation) {
  return async (scope: Page | Locator) => {
    if (expected.folder) {
      await openExplorerFolder(scope, expected.folder, expected.title);
    }
    await openExplorerDocument(scope, expected.title);
    await assertImagesDecoded(
      scope.locator("img.file-document-media-preview"),
      expected.imageCount,
    );
  };
}

function equipmentDetail(expected: EquipmentExpectation) {
  return async (scope: Page | Locator) => {
    await openExplorerDocument(scope, expected.title);
    for (const value of [
      expected.fields.make,
      expected.fields.model,
      expected.fields.serialNumber,
    ]) {
      await expect(
        scope
          .locator(".structured-document-read-fields")
          .getByText(value, { exact: true }),
      ).toBeVisible();
    }
    await assertImagesDecoded(
      scope.locator("img.structured-document-slot-preview-image"),
      expected.imageCount,
    );
    // The seeded avatar shows its photo, not the type's fallback icon.
    await assertImagesDecoded(
      scope.getByRole("img", {
        name: `Avatar for ${expected.fields.make} ${expected.fields.model}`,
        exact: true,
      }),
      1,
    );
  };
}

function trackerDetail(
  expected: TrackerExpectation,
  kind: "weight" | "bloodPressure",
) {
  return async (scope: Page | Locator) => {
    await openExplorerDocument(scope, expected.title);
    const charts =
      kind === "weight"
        ? [...new Set(expected.rows.map(({ unit }) => unit))].map((unit) => ({
            name: `Weight over time (${unit})`,
            points: expected.rows.filter(
              ({ unit: rowUnit }) => rowUnit === unit,
            ).length,
          }))
        : [{ name: "Blood pressure over time", points: expected.rowCount * 2 }];
    for (const { name, points } of charts) {
      const chart = scope.getByRole("img", { name, exact: true });
      await expect(chart).toBeVisible({ timeout: 20_000 });
      await expect(chart.locator("circle")).toHaveCount(points);
    }
    const table = scope.getByRole("table", {
      name: kind === "weight" ? "Entries" : "Readings",
      exact: true,
    });
    await expect(table.locator("tbody tr")).toHaveCount(expected.rowCount);
    for (const {
      measuredAt = "",
      weight,
      unit,
      systolic,
      diastolic,
    } of expected.rows) {
      // Compact tables fold the value and its caption into one cell.
      const row = table.locator("tbody tr").filter({
        hasText: measuredAt.slice(0, 19).replace("T", " "),
      });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(
        kind === "weight"
          ? `${weight} ${unit}`
          : `${systolic}/${diastolic} mmHg`,
      );
    }
  };
}

export const HOUSEHOLD_SCREENS = [
  {
    name: "family-photo-album",
    open: photoAlbumScreen(),
  },
  ...seedExpectations.photos.map((expected, index) => ({
    name: `family-photo-${index + 1}`,
    open: photoDetail(expected),
  })),
  ...seedExpectations.tools.map((expected, index) => ({
    name: `tool-detail-${index + 1}`,
    open: equipmentDetail(expected),
  })),
  ...seedExpectations.appliances.map((expected, index) => ({
    name: `appliance-detail-${index + 1}`,
    open: equipmentDetail(expected),
  })),
  ...[
    { name: "tool-receipt", expected: seedExpectations.tools[0] },
    { name: "appliance-receipt", expected: seedExpectations.appliances[0] },
  ].map(({ name, expected }) => {
    if (!expected) throw new Error(`Missing receipt capture fixture: ${name}`);
    return { name, open: openDocumentImage(expected, "Receipt") };
  }),
  {
    name: "weight-detail",
    open: trackerDetail(seedExpectations.weight, "weight"),
  },
  {
    name: "blood-pressure-detail",
    open: trackerDetail(seedExpectations.bloodPressure, "bloodPressure"),
  },
].map((screen) => ({
  ...screen,
  route: "/app/explorer",
  menuLabel: "Explorer",
}));
