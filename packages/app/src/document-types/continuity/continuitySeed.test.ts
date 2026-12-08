import { expect, test } from "bun:test";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import {
  appendNoteAddition,
  continuityFolders,
} from "@tearleads/app-domain/document-types/continuity/continuityFolders";
import { continuityGroups } from "@tearleads/app-domain/document-types/continuity/continuityRoster";
import {
  continuityDocuments,
  type SeedDocument,
} from "@tearleads/app-domain/document-types/continuity/seedDocuments";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import { trackerGraphTimestamp } from "@tearleads/app-domain/document-types/shared/timeSeriesGraphData";
import {
  projectStoredDocumentState,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";

interface Detail {
  readonly title: string;
  readonly imageCount?: number;
  readonly pageCount?: number;
  readonly attributeCount?: number;
  readonly avatar?: string;
}

function project(document: SeedDocument) {
  return projectStoredDocumentState(
    {
      documentKind: document.kind,
      structuredFields: document.fields ?? {},
      text: document.text ?? "",
      rows: document.rows?.map((fields, index) => ({
        id: String(index),
        fields,
      })),
    },
    APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  );
}

// The CLI's seed tests write these documents to an API and read every one back
// from a fresh device. This pins the other half of the Continuity contract:
// each document the screenshot run asserts on exists exactly once, under the
// title and image count `expectations.json` promises, with valid fields.
test("pinned Continuity yields every promised document, title, image, and tracker row", async () => {
  const { spec, readAttachment } = await loadContinuityAssets();
  const expected = JSON.parse(
    new TextDecoder().decode(await readAttachment("expectations.json")),
  );
  const documents = continuityDocuments(spec);
  const folders = continuityFolders(spec, { referenceDate: "2026-12-01" });
  const folderFiles = folders.flatMap((folder) => folder.files);
  const allDocuments = [
    ...documents,
    ...folders.flatMap((folder) => [
      ...folder.notes.map(({ document }) => document),
      ...folder.calendars,
    ]),
    ...folderFiles.map(({ document }) => document),
  ];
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
  // The root's documents and the album's photos; the records members add to
  // are pinned with the folders below.
  const promisedDocuments = [
    ...documents,
    ...folderFiles
      .filter(({ additions }) => additions.length === 0)
      .map(({ document }) => document),
  ];

  const contacts = documents.filter(({ kind }) => kind === "contact");
  expect(contacts.map((contact) => project(contact).title)).toContain(
    expected.contact.displayName,
  );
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

  const promised: [StoredDocumentKind, readonly Detail[]][] = [
    ["drivers_license", [expected.driversLicense]],
    ["passport", [expected.passport]],
    ["birth_certificate", [expected.birthCertificate]],
    ["credit_card", [expected.creditCard]],
    ["image", expected.photos],
    ["pdf", expected.pdfs],
    ["tool", expected.tools],
    ["appliance", expected.appliances],
    ["weight", [expected.weight]],
    ["blood_pressure", [expected.bloodPressure]],
    ["passcode", expected.passcodes],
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
      expect(document.attachments).toHaveLength(detail.imageCount ?? 0);
      const { byteLength, mimeType, pageCount } = document.fields ?? {};
      if (kind === "pdf") {
        expect(mimeType).toBe("application/pdf");
        expect(pageCount).toBe(String(detail.pageCount));
      }
      if (kind === "passcode") {
        expect(document.rows ?? []).toHaveLength(detail.attributeCount ?? 0);
      } else {
        for (const { measuredAt = "" } of document.rows ?? []) {
          expect(Number.isFinite(trackerGraphTimestamp(measuredAt))).toBe(true);
        }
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
        if (
          (kind === "tool" || kind === "appliance") &&
          attachment.slot !== "receipt-image"
        )
          expect(attachment.multiple).toBe(true);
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
  expect(
    continuityGroups(spec).map(({ name, members }) => ({
      name,
      members: members.map(
        ({ firstName, lastName }) => `${firstName} ${lastName}`,
      ),
    })),
  ).toEqual(expected.groups);
});

test("pinned Continuity folders hold notes, files, and calendars matching expectations", async () => {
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
  const folder = (name: string) =>
    spec.folders?.find((candidate) => candidate.name === name);
  expect(
    continuityFolders(spec, { referenceDate: "2026-12-01" }).map(
      ({ name, grants, notes, files, calendars }) => ({
        name,
        grants,
        notes: notes.map(({ document, additions }) => ({
          title: project(document).title,
          text: additions.reduce(
            (text, { text: line }) => appendNoteAddition(text, line) ?? text,
            document.text ?? "",
          ),
          authors: additions.map(({ author }) => authors.get(author)),
        })),
        ...(files.length
          ? {
              files: files.map(({ document }, index) => {
                const source = folder(name)?.files?.[index];
                return {
                  kind: document.kind,
                  title: project(document).title,
                  imageCount: document.attachments.length,
                  // A file members add to also promises what each one adds.
                  ...(source?.additions
                    ? {
                        fields: source.fields,
                        ...(source.rows ? { rows: source.rows } : {}),
                        additions: source.additions.map((addition) => ({
                          ...addition,
                          author: authors.get(addition.author),
                        })),
                      }
                    : {}),
                };
              }),
            }
          : {}),
        ...(calendars.length
          ? {
              calendars: calendars.map((calendar) => {
                const { color, timeZone } = calendar.fields ?? {};
                return {
                  name: project(calendar).title,
                  color,
                  timeZone,
                  eventTitles: (calendar.rows ?? []).map(({ title }) => title),
                };
              }),
            }
          : {}),
      }),
    ),
  ).toEqual(expected.folders);
});
