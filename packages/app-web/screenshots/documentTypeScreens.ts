import { expect, type Locator, type Page } from "@playwright/test";
import {
  type DocumentTypeExpectation,
  type FolderExpectation,
  type PdfExpectation,
  seedExpectations,
  type VehicleExpectation,
} from "./continuity";
import { openExplorerDocument } from "./documentImages";
import { openExplorerFolderPath } from "./householdScreens";
import {
  assertAtLeastImagesDecoded,
  assertImagesDecoded,
} from "./imageReadiness";

/*
 * Detail captures for document kinds and nested folders in the Continuity
 * dataset: vehicle, health insurance policy, fishing license,
 * eyeglass prescription, medication with intake log, personal to-do list,
 * .env file, JSON file, audio memo, video clip, PDF statement, generic file,
 * and a 3-level nested shared folder.
 */

type Scope = Page | Locator;

async function openAtPath(
  scope: Scope,
  title: string,
  folderPath?: readonly string[],
): Promise<void> {
  if (folderPath?.length) {
    await openExplorerFolderPath(scope, folderPath, title);
  }
  await openExplorerDocument(scope, title);
}

async function expectReadFieldValues(
  scope: Scope,
  values: readonly (string | undefined)[],
): Promise<void> {
  const fields = scope.locator(".structured-document-read-fields");
  await expect(fields).toBeVisible({ timeout: 20_000 });
  for (const value of values) {
    if (!value) continue;
    await expect(fields.getByText(value, { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
  }
}

function vehicleDetail(expected: VehicleExpectation) {
  return async (scope: Scope) => {
    await openExplorerDocument(scope, expected.title);
    await expectReadFieldValues(scope, [
      expected.fields.make,
      expected.fields.model,
      expected.fields.vin,
      expected.fields.licensePlate,
    ]);
    await assertImagesDecoded(
      scope.getByRole("img", {
        name: `Avatar for ${expected.fields.make} ${expected.fields.model}`,
        exact: true,
      }),
      1,
    );
    const expectedPdfs =
      (expected.hasRegistrationPdf ? 1 : 0) + (expected.hasTitlePdf ? 1 : 0);
    await expect(
      scope.locator("button.structured-document-slot-preview-button"),
    ).toHaveCount(expected.imageCount + expectedPdfs, { timeout: 20_000 });
    if (expected.hasTitlePdf) {
      await expect(
        scope.getByRole("button", { name: "Open Title", exact: true }),
      ).toBeVisible({ timeout: 20_000 });
    }
    if (expected.hasRegistrationPdf) {
      await expect(
        scope.getByRole("button", { name: "Open Registration", exact: true }),
      ).toBeVisible({ timeout: 20_000 });
    }
    // PDF slots render either a generated first-page thumbnail `<img>` or a
    // placeholder button; wait for all mounted preview images to decode.
    await assertAtLeastImagesDecoded(
      scope.locator("img.structured-document-slot-preview-image"),
      expected.imageCount,
    );
    const table = scope.getByRole("table", {
      name: "Service History",
      exact: true,
    });
    await expect(table.locator("tbody tr")).toHaveCount(expected.serviceCount, {
      timeout: 20_000,
    });
  };
}

function structuredDetail(
  expected: DocumentTypeExpectation,
  fieldKeys: readonly string[],
  attachments?: {
    readonly total?: number;
    readonly minImages?: number;
  },
) {
  return async (scope: Scope) => {
    await openAtPath(scope, expected.title, expected.folderPath);
    await expectReadFieldValues(
      scope,
      fieldKeys.map((key) => expected.fields[key]),
    );
    if (attachments?.total) {
      await expect(
        scope.locator("button.structured-document-slot-preview-button"),
      ).toHaveCount(attachments.total, { timeout: 20_000 });
    }
    if (attachments?.minImages) {
      await assertAtLeastImagesDecoded(
        scope.locator("img.structured-document-slot-preview-image"),
        attachments.minImages,
      );
    }
  };
}

function medicationDetail(expected: DocumentTypeExpectation) {
  return async (scope: Scope) => {
    const { medicationName, strength, pharmacy } = expected.fields;
    await openAtPath(scope, expected.title, expected.folderPath);
    await expectReadFieldValues(scope, [medicationName, strength, pharmacy]);
    if (expected.imageCount > 0) {
      await expect(
        scope.locator("button.structured-document-slot-preview-button"),
      ).toHaveCount(expected.imageCount, { timeout: 20_000 });
      await assertAtLeastImagesDecoded(
        scope.locator("img.structured-document-slot-preview-image"),
        1,
      );
    }
    const table = scope.getByRole("table", {
      name: "Intake Log",
      exact: true,
    });
    await expect(table.locator("tbody tr")).toHaveCount(
      expected.rowCount ?? 0,
      { timeout: 20_000 },
    );
  };
}

function personalTodoListDetail(expected: DocumentTypeExpectation) {
  return async (scope: Scope) => {
    await openAtPath(scope, expected.title, expected.folderPath);
    await expect(scope.locator("li[data-item-id]")).toHaveCount(
      expected.rowCount ?? 0,
      { timeout: 20_000 },
    );
    await expect
      .poll(() => scope.locator("li.todo-item--subtask").count(), {
        timeout: 20_000,
      })
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(() => scope.locator(".todo-chip").count(), { timeout: 20_000 })
      .toBeGreaterThanOrEqual(3);
  };
}

function envFileDetail(expected: DocumentTypeExpectation) {
  return async (scope: Scope) => {
    await openAtPath(scope, expected.title, expected.folderPath);
    const table = scope.getByRole("table", { name: "Variables", exact: true });
    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(expected.rowCount ?? 0, { timeout: 20_000 });
    await expect(rows.first().locator("td").first()).not.toHaveText("", {
      timeout: 20_000,
    });
  };
}

function jsonFileDetail(expected: DocumentTypeExpectation) {
  return async (scope: Scope) => {
    await openAtPath(scope, expected.title, expected.folderPath);
    const preview = scope.locator("pre.json-file-content-view");
    await expect(preview).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(
        async () => {
          const text = (await preview.textContent())?.trim() ?? "";
          if (!text) return false;
          const parsed: unknown = JSON.parse(text);
          return (
            typeof parsed === "object" &&
            parsed !== null &&
            Object.keys(parsed).length > 0
          );
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  };
}

function mediaFileDetail(
  expected: DocumentTypeExpectation,
  tag: "audio" | "video",
) {
  return async (scope: Scope) => {
    await openAtPath(scope, expected.title, expected.folderPath);
    await expect(
      scope.getByRole("region", { name: "File preview" }),
    ).toBeVisible({ timeout: 30_000 });
    const media = scope.locator(`${tag}.file-document-media-preview`);
    await expect(media).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => media.getAttribute("src"), { timeout: 30_000 })
      .toMatch(/^blob:/u);
    const minReadyState = tag === "video" ? 2 : 1;
    await expect
      .poll(
        () =>
          media.evaluate(
            (el, min) => (el as HTMLMediaElement).readyState >= min,
            minReadyState,
          ),
        { timeout: 20_000 },
      )
      .toBe(true);
  };
}

function pdfDetail(expected: PdfExpectation) {
  return async (scope: Scope) => {
    await openAtPath(
      scope,
      expected.title,
      expected.folder ? [expected.folder] : undefined,
    );
    await expect(scope.locator(".file-document-pdf-page-count")).toHaveText(
      `1 / ${expected.pageCount}`,
      { timeout: 30_000 },
    );
    await expect(
      scope.locator(".file-document-pdf-pages canvas").first(),
    ).toBeVisible({ timeout: 30_000 });
  };
}

function genericFileDetail(expected: DocumentTypeExpectation) {
  return async (scope: Scope) => {
    const { fileName, mimeType } = expected.fields;
    await openAtPath(scope, expected.title, expected.folderPath);
    await expect(
      scope
        .getByText(fileName ?? expected.title, {
          exact: true,
        })
        .first(),
    ).toBeVisible({ timeout: 20_000 });
    if (mimeType) {
      await expect(
        scope.getByText(mimeType, { exact: true }).first(),
      ).toBeVisible({ timeout: 20_000 });
    }
  };
}

function findDeepestFolder(
  folders: readonly FolderExpectation[],
  parentPath: readonly string[] = [],
): {
  readonly path: readonly string[];
  readonly itemTitles: readonly string[];
} | null {
  let best: {
    readonly path: readonly string[];
    readonly itemTitles: readonly string[];
  } | null = null;
  for (const folder of folders) {
    const path = [...parentPath, folder.name];
    const itemTitles = [
      ...folder.notes.map(({ title }) => title),
      ...(folder.files ?? []).map(({ title }) => title),
      ...(folder.calendars ?? []).map(({ name }) => name),
    ];
    if (
      !folder.primaryDocument &&
      path.length >= 2 &&
      itemTitles.length > 0 &&
      (!best || path.length > best.path.length)
    ) {
      best = { path, itemTitles };
    }
    const nested = findDeepestFolder(folder.folders ?? [], path);
    if (nested && (!best || nested.path.length > best.path.length)) {
      best = nested;
    }
  }
  return best;
}

function required<T>(item: T | undefined, label: string): T {
  if (!item) throw new Error(`Continuity has no ${label} capture fixture.`);
  return item;
}

const vehicle = required(seedExpectations.vehicles[0], "vehicle");
const rootPolicy = required(
  seedExpectations.insurancePolicies.find((item) => !item.folderPath),
  "root insurance policy",
);
const rootLicense = required(
  seedExpectations.licenses.find((item) => !item.folderPath),
  "root license",
);
const rootPrescription = required(
  seedExpectations.eyeglassPrescriptions.find((item) => !item.folderPath),
  "root eyeglass prescription",
);
const rootMedication = required(
  seedExpectations.medications.find((item) => !item.folderPath),
  "root medication",
);
const personalTodoList = required(
  seedExpectations.todoLists.find((item) => !item.folderPath),
  "personal to-do list",
);
const envFile = required(seedExpectations.envFiles[0], ".env file");
const jsonFile = required(seedExpectations.jsonFiles[0], "JSON file");
const audioFile = required(seedExpectations.audio[0], "audio clip");
const videoFile = required(seedExpectations.videos[0], "video clip");
const rootPdf = required(
  seedExpectations.pdfs.find((item) => !item.folder),
  "root PDF",
);
const rootGenericFile = required(
  seedExpectations.genericFiles.find((item) => !item.folderPath),
  "root generic file",
);
const deepestFolder = required(
  findDeepestFolder(seedExpectations.folders) ?? undefined,
  "nested folder",
);

export const DOCUMENT_TYPE_SCREENS = [
  { name: "vehicle-detail", open: vehicleDetail(vehicle) },
  {
    name: "insurance-policy-detail",
    open: structuredDetail(rootPolicy, ["planName", "memberId", "rxBin"], {
      total: rootPolicy.imageCount,
      minImages: 2,
    }),
  },
  {
    name: "license-detail",
    open: structuredDetail(
      rootLicense,
      ["holderName", "issuer", "licenseNumber"],
      { total: rootLicense.imageCount, minImages: rootLicense.imageCount },
    ),
  },
  {
    name: "eyeglass-prescription-detail",
    open: structuredDetail(rootPrescription, [
      "prescriber",
      "rightSphere",
      "leftSphere",
      "pupillaryDistance",
    ]),
  },
  { name: "medication-detail", open: medicationDetail(rootMedication) },
  {
    name: "personal-todo-list-detail",
    open: personalTodoListDetail(personalTodoList),
  },
  { name: "env-file-detail", open: envFileDetail(envFile) },
  { name: "json-file-detail", open: jsonFileDetail(jsonFile) },
  { name: "audio-detail", open: mediaFileDetail(audioFile, "audio") },
  { name: "video-detail", open: mediaFileDetail(videoFile, "video") },
  { name: "pdf-detail", open: pdfDetail(rootPdf) },
  { name: "generic-file-detail", open: genericFileDetail(rootGenericFile) },
  {
    name: "nested-folder-detail",
    open: async (scope: Scope) => {
      const [firstTitle] = deepestFolder.itemTitles;
      if (!firstTitle) throw new Error("Nested folder has no items.");
      await openExplorerFolderPath(scope, deepestFolder.path, firstTitle);
      for (const title of deepestFolder.itemTitles) {
        await expect(
          scope.locator(".explorer-item-row-button", { hasText: title }),
        ).toHaveCount(1, { timeout: 30_000 });
      }
    },
  },
].map((screen) => ({
  ...screen,
  route: "/app/explorer",
  menuLabel: "Explorer",
}));
