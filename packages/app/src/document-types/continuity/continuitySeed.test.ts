import { expect, test } from "bun:test";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import {
  appendNoteAddition,
  type ContinuityFolder,
  continuityFolders,
} from "@tearleads/app-domain/document-types/continuity/continuityFolders";
import {
  continuityDocuments,
  type SeedDocument,
} from "@tearleads/app-domain/document-types/continuity/seedDocuments";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import { trackerGraphTimestamp } from "@tearleads/app-domain/document-types/shared/timeSeriesGraphData";
import { projectDocumentWithRust } from "@tearleads/app-domain/rust-document-projector-test-utils";
import type { StoredDocumentKind } from "@tearleads/client-sdk";

interface Detail {
  readonly title: string;
  readonly imageCount?: number;
  readonly hasRegistrationPdf?: boolean;
  readonly hasTitlePdf?: boolean;
  readonly pageCount?: number;
  readonly attributeCount?: number;
  readonly rowCount?: number;
  readonly serviceCount?: number;
  readonly avatar?: string;
}

function project(document: SeedDocument) {
  return projectDocumentWithRust({
    documentKind: document.kind,
    structuredFields: document.fields ?? {},
    text: document.text ?? "",
    rows: document.rows?.map((fields, index) => ({
      id: String(index),
      fields,
    })),
  });
}

function flattenFolders(
  folders: readonly ContinuityFolder[],
): readonly ContinuityFolder[] {
  return folders.flatMap((folder) => [
    folder,
    ...flattenFolders(folder.folders),
  ]);
}

function expectedAttachmentCount(
  kind: StoredDocumentKind,
  detail: Detail,
): number {
  if (kind === "vehicle") {
    return (
      (detail.imageCount ?? 0) +
      (detail.hasRegistrationPdf ? 1 : 0) +
      (detail.hasTitlePdf ? 1 : 0)
    );
  }
  return detail.imageCount ?? 0;
}

// The CLI's seed tests write these documents to an API and read every one back
// from a fresh device. This pins the other half of the Continuity contract:
// all 25 document kinds exist with zero validation issues, under the titles and
// attachments `expectations.json` promises, including nested folders.
test("pinned Continuity yields all 25 document kinds with valid fields, rows, and attachments", async () => {
  const { spec, readAttachment } = await loadContinuityAssets();
  const expected = JSON.parse(
    new TextDecoder().decode(await readAttachment("expectations.json")),
  );
  const documents = continuityDocuments(spec, "2026-12-01");
  const folders = continuityFolders(spec, { referenceDate: "2026-12-01" });
  const flatFolders = flattenFolders(folders);
  const folderFiles = flatFolders.flatMap((folder) => folder.files);
  const allDocuments = [
    ...documents,
    ...flatFolders.flatMap((folder) => [
      ...folder.notes.map(({ document }) => document),
      ...folder.calendars.map(({ document }) => document),
    ]),
    ...folderFiles.map(({ document }) => document),
  ];

  // Every one of Tearleads' 25 document kinds is represented in Continuity.
  const seededKinds = new Set(allDocuments.map(({ kind }) => kind));
  for (const definition of APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS) {
    expect(seededKinds.has(definition.kind)).toBe(true);
  }

  for (const document of allDocuments) {
    expect(project(document).fieldValidationIssues).toEqual([]);
  }
  // A file stays valid once every member's fields and rows are in.
  for (const { document, additions } of folderFiles) {
    expect(
      project({
        ...document,
        fields: Object.assign(
          { ...document.fields },
          ...additions.map(({ fields }) => fields ?? {}),
        ),
        rows: [
          ...(document.rows ?? []),
          ...additions.flatMap(({ rows }) => rows ?? []),
        ],
      }).fieldValidationIssues,
    ).toEqual([]);
  }

  const contacts = documents.filter(({ kind }) => kind === "contact");
  expect(contacts.map((contact) => project(contact).title)).toContain(
    expected.contact.displayName,
  );
  for (const contact of contacts) {
    expect(contact.rows?.length).toBeGreaterThanOrEqual(1);
    const { recordType } = contact.rows?.[0] ?? {};
    expect(recordType).toBe("postalAddress");
  }
  const notes = documents.filter(({ kind }) => kind === "note");
  expect(notes.map((note) => project(note).title)).toContain(
    expected.note.title,
  );

  const birthCertificate = documents.find(
    ({ kind }) => kind === "birth_certificate",
  );
  const { issueDate } = birthCertificate?.fields ?? {};
  expect(issueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  for (const document of documents) {
    expect(document.fields ?? {}).not.toHaveProperty("dateIssued");
    expect(document.fields ?? {}).not.toHaveProperty(
      "registrationExpirationDate",
    );
  }

  const rootBloodPressure = documents.find(
    ({ kind }) => kind === "blood_pressure",
  );
  expect(rootBloodPressure).toBeDefined();
  expect(rootBloodPressure ? project(rootBloodPressure).title : "").toBe(
    expected.bloodPressure.title,
  );
  expect(rootBloodPressure?.rows ?? []).toHaveLength(
    expected.bloodPressure.rowCount,
  );
  for (const { measuredAt = "" } of rootBloodPressure?.rows ?? []) {
    expect(Number.isFinite(trackerGraphTimestamp(measuredAt))).toBe(true);
  }

  const promisedDocuments = [
    ...documents,
    ...folderFiles.map(({ document }) => document),
  ];
  const promised: [StoredDocumentKind, readonly Detail[]][] = [
    ["drivers_license", expected.driversLicenses],
    ["passport", expected.passports],
    ["birth_certificate", [expected.birthCertificate]],
    ["credit_card", [expected.creditCard]],
    ["image", expected.photos],
    ["pdf", expected.pdfs],
    ["tool", expected.tools],
    ["appliance", expected.appliances],
    ["vehicle", expected.vehicles],
    ["weight", [expected.weight]],
    ["passcode", expected.passcodes],
    ["insurance_policy", expected.insurancePolicies],
    ["license", expected.licenses],
    ["eyeglass_prescription", expected.eyeglassPrescriptions],
    ["medication", expected.medications],
    ["todo_list", expected.todoLists],
    ["env_file", expected.envFiles],
    ["json_file", expected.jsonFiles],
    ["audio", expected.audio],
    ["video", expected.videos],
    ["generic_file", expected.genericFiles],
  ];
  expect(expected.pdfs.length).toBeGreaterThanOrEqual(3);
  for (const [kind, details] of promised) {
    const ofKind = promisedDocuments.filter(
      (document) => document.kind === kind,
    );
    expect(ofKind).toHaveLength(details.length);
    for (const detail of details) {
      const matches = ofKind.filter(
        (document) => project(document).title === detail.title,
      );
      expect(matches).toHaveLength(1);
      const [document] = matches;
      if (!document) throw new Error(`Missing fixture for ${detail.title}`);
      expect(document.attachments).toHaveLength(
        expectedAttachmentCount(kind, detail),
      );
      const { byteLength, mimeType, pageCount } = document.fields ?? {};
      if (kind === "pdf") {
        expect(mimeType).toBe("application/pdf");
        expect(pageCount).toBe(String(detail.pageCount));
      }
      if (kind === "passcode") {
        expect(document.rows ?? []).toHaveLength(detail.attributeCount ?? 0);
      } else if (kind === "weight") {
        for (const { measuredAt = "" } of document.rows ?? []) {
          expect(Number.isFinite(trackerGraphTimestamp(measuredAt))).toBe(true);
        }
      } else if (kind === "vehicle") {
        expect(document.rows ?? []).toHaveLength(detail.serviceCount ?? 0);
      } else if (kind === "json_file") {
        expect(() => JSON.parse(document.text ?? "")).not.toThrow();
      }
      expect(document.attachments.find(({ avatar }) => avatar)?.file).toBe(
        detail.avatar,
      );
      for (const attachment of document.attachments) {
        const bytes = await readAttachment(attachment.file);
        expect(bytes.length).toBeGreaterThan(0);
        if (kind === "pdf") {
          expect(attachment.mimeType).toBe("application/pdf");
          expect(bytes.length).toBe(Number(byteLength));
          const text = new TextDecoder("ascii").decode(bytes);
          expect(text.startsWith("%PDF-1.4\n")).toBe(true);
          expect(text.endsWith("%%EOF\n")).toBe(true);
        }
        if (kind === "audio") {
          expect(new TextDecoder("ascii").decode(bytes.slice(0, 4))).toBe(
            "RIFF",
          );
          expect(bytes.length).toBe(Number(byteLength));
        }
        if (kind === "video") {
          expect(new TextDecoder("ascii").decode(bytes.slice(4, 8))).toBe(
            "ftyp",
          );
          expect(bytes.length).toBe(Number(byteLength));
        }
        if (kind === "generic_file") {
          expect(bytes.length).toBe(Number(byteLength));
        }
        if (
          (kind === "tool" || kind === "appliance" || kind === "vehicle") &&
          attachment.slot !== "receipt-image" &&
          attachment.slot !== "registration" &&
          attachment.slot !== "title"
        ) {
          expect(attachment.multiple).toBe(true);
        }
      }
    }
  }
});

test("single-image slots refuse unknown aliases and duplicates", async () => {
  const { spec } = await loadContinuityAssets();
  const withSlots = (slots: readonly string[]) => ({
    ...spec,
    files: [
      {
        kind: "drivers_license" as const,
        fields: { licenseId: "TEST" },
        attachments: slots.map((slot) => ({
          file: "front.png",
          mimeType: "image/png",
          slot,
        })),
      },
    ],
  });
  // The accepted aliases resolve, so each refusal below is the slot guard's.
  expect(continuityDocuments(withSlots(["front", "back"]))).toBeDefined();
  for (const slots of [
    ["f"],
    ["front", "front"],
    ["front", "driver-license-front-image"],
  ]) {
    expect(() => continuityDocuments(withSlots(slots))).toThrow(
      "Unknown or duplicate drivers_license attachment slot",
    );
  }
});

test("pinned Continuity groups resolve to the roster names the screenshot run asserts", async () => {
  const { spec, readAttachment } = await loadContinuityAssets();
  const expected = JSON.parse(
    new TextDecoder().decode(await readAttachment("expectations.json")),
  );
  const contacts = new Map(
    (spec.contacts ?? []).map((contact) => [contact.id, contact]),
  );
  const resolvedGroups = (spec.groups ?? []).map((group) => ({
    name: group.name,
    members: group.members.map((contactId) => {
      const fields = contacts.get(contactId)?.fields;
      if (!fields?.firstName || !fields.lastName) {
        throw new Error(`Group member ${contactId} has no contact name.`);
      }
      return `${fields.firstName} ${fields.lastName}`;
    }),
  }));
  expect(resolvedGroups).toEqual(expected.groups);
});

test("pinned Continuity folders hold notes, files, calendars, and nested subfolders matching expectations", async () => {
  const { spec, readAttachment } = await loadContinuityAssets();
  const expected = JSON.parse(
    new TextDecoder().decode(await readAttachment("expectations.json")),
  );
  const authors = new Map(
    (spec.contacts ?? []).map(({ id, fields }) => [
      id,
      `${fields.firstName} ${fields.lastName}`,
    ]),
  );
  type SourceFolder = NonNullable<typeof spec.folders>[number];
  const mapFolder = (
    folder: ContinuityFolder,
    source: SourceFolder | undefined,
  ): Record<string, unknown> => ({
    name: folder.name,
    ...(folder.icon ? { icon: folder.icon } : {}),
    ...(folder.favorite ? { favorite: true } : {}),
    grants: folder.grants.map((grant) => ({
      ...("user" in grant
        ? { user: authors.get(grant.user) }
        : { group: grant.group }),
      access: grant.access,
      ...(grant.grantedBy ? { grantedBy: authors.get(grant.grantedBy) } : {}),
    })),
    notes: folder.notes.map(({ document, additions }) => ({
      title: project(document).title,
      text: additions.reduce(
        (text, { text: line }) => appendNoteAddition(text, line) ?? text,
        document.text ?? "",
      ),
      authors: additions.map(({ author }) => authors.get(author)),
      ...(document.attachments.length
        ? { attachmentCount: document.attachments.length }
        : {}),
      ...(document.favorite ? { favorite: true } : {}),
    })),
    ...(folder.files.length
      ? {
          files: folder.files.map(({ document }, index) => {
            const sourceFile = source?.files?.[index];
            return {
              kind: document.kind,
              title: project(document).title,
              imageCount: document.attachments.length,
              // A file members add to also promises what each one adds.
              ...(sourceFile?.additions
                ? {
                    fields: sourceFile.fields,
                    ...(sourceFile.rows ? { rows: sourceFile.rows } : {}),
                    additions: sourceFile.additions.map((addition) => ({
                      ...addition,
                      author: authors.get(addition.author),
                    })),
                  }
                : {}),
            };
          }),
        }
      : {}),
    ...(folder.calendars.length
      ? {
          calendars: folder.calendars.map(({ document, additions }) => {
            const { color, timeZone } = document.fields ?? {};
            const additionRows = additions.flatMap(({ rows }) => rows);
            const calAuthors = additions.map(({ author }) =>
              authors.get(author),
            );
            return {
              name: project(document).title,
              color,
              timeZone,
              eventTitles: [...(document.rows ?? []), ...additionRows].map(
                ({ title }) => title,
              ),
              ...(calAuthors.length ? { authors: calAuthors } : {}),
            };
          }),
        }
      : {}),
    ...(folder.linkedDocuments?.length
      ? { linkedDocuments: folder.linkedDocuments }
      : {}),
    ...(folder.primaryDocument
      ? { primaryDocument: folder.primaryDocument }
      : {}),
    ...(folder.folders.length
      ? {
          folders: folder.folders.map((child, index) =>
            mapFolder(child, source?.folders?.[index]),
          ),
        }
      : {}),
  });
  const mappedFolders = continuityFolders(spec, {
    referenceDate: "2026-12-01",
  }).map((folder, index) => mapFolder(folder, spec.folders?.[index]));
  expect(mappedFolders).toEqual(expected.folders);

  expect((spec.admins ?? []).map((id) => authors.get(id))).toEqual(
    expected.admins,
  );
  const allGrants = flattenFolders(
    continuityFolders(spec, { referenceDate: "2026-12-01" }),
  ).flatMap((folder) => folder.grants);
  expect(
    allGrants.filter((grant) => "user" in grant).length,
  ).toBeGreaterThanOrEqual(2);
  expect(
    allGrants.filter((grant) => Boolean(grant.grantedBy)).length,
  ).toBeGreaterThanOrEqual(2);
});
