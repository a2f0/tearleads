import { expect, test } from "bun:test";
import { ENV_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/env-file/envFileDocumentDefinition";
import { AVATAR_PHOTO_FIELD } from "@tearleads/app-domain/document-types/shared/documentPhotos";
import type { DocumentRow, DocumentSummary } from "@tearleads/client-sdk";
import {
  type DocumentVersionCopyContent,
  saveDocumentVersionCopy,
} from "./saveDocumentVersionCopy";

type CopyInput = Parameters<typeof saveDocumentVersionCopy>[0];
type OpenInput = Parameters<CopyInput["openDocument"]>[0];

function row(id: string, fields: Record<string, string>): DocumentRow {
  return {
    createdAt: "2030-01-01T00:00:00.000Z",
    createdBy: "user-1",
    createdByPeer: "1",
    fieldEditors: {},
    fields,
    id,
    updatedAt: "2030-01-01T00:00:00.000Z",
    updatedBy: "user-1",
    updatedByPeer: "1",
  };
}

const CONTACT: DocumentVersionCopyContent = {
  documentKind: "contact",
  rows: [
    row("row-b", { recordType: "postalAddress", street: "2 Second St" }),
    row("row-a", { recordType: "postalAddress", street: "1 First St" }),
  ],
  structuredFields: { firstName: "Ada" },
  text: "",
};

const NOTE: DocumentVersionCopyContent = {
  documentKind: "note",
  rows: [],
  structuredFields: {},
  text: "an earlier version",
};

const SUMMARY: DocumentSummary = {
  containerId: "folder-1",
  documentId: null,
  documentKind: "note",
  id: "copy-1",
  title: "an earlier version",
  updatedAt: "2030-01-01T12:00:00.000Z",
};

interface StoreOptions {
  readonly initialized?: boolean;
  readonly ready?: boolean;
  readonly throws?: boolean;
}

/** A store that records how it was opened and what was asked of it. */
function harness(options: StoreOptions = {}) {
  const opened: OpenInput[] = [];
  const events: string[] = [];
  const openDocument: CopyInput["openDocument"] = (input) => {
    opened.push(input);
    return {
      ensureInitialized: async () => {
        events.push("initialized");
        if (options.throws) throw new Error("the database closed");
        return options.initialized ?? true;
      },
      getSnapshot: () => ({
        documentId: null,
        documentKind: input.initialDocumentKind,
        ready: options.ready ?? true,
        title: "from the store",
      }),
      requestSync: () => {
        events.push("sync");
      },
    };
  };
  /** Saves `content` to the folder as `copy-1`. */
  const save = (
    content: DocumentVersionCopyContent,
    loadDocumentSummary: CopyInput["loadDocumentSummary"] = async () => SUMMARY,
  ) =>
    saveDocumentVersionCopy({
      containerId: "folder-1",
      content,
      createLocalId: () => "copy-1",
      loadDocumentSummary,
      openDocument,
    });
  /** A summary read that is recorded with the store's events. */
  const recordedSummary = async (localId: string) => {
    events.push(`summary:${localId}`);
    return SUMMARY;
  };
  return { events, opened, recordedSummary, save };
}

const NO_SUMMARY = [
  async () => null,
  async () => {
    throw new Error("the summary query failed");
  },
];

test("a copy is born in the folder with the version's content", async () => {
  const store = harness();

  const copy = await store.save(NOTE, store.recordedSummary);

  expect(store.opened).toEqual([
    {
      containerId: "folder-1",
      initialDocumentKind: "note",
      initialRows: [],
      initialStructuredFields: {},
      initialText: "an earlier version",
      localId: "copy-1",
    },
  ]);
  expect(copy).toBe(SUMMARY);
  // Its sync is asked for only once it exists, and before the summary read.
  expect(store.events).toEqual(["initialized", "sync", "summary:copy-1"]);
});

test("rows keep their order and cells but not their ids or stamps", async () => {
  const store = harness();

  await store.save(CONTACT);

  expect(store.opened[0]?.initialDocumentKind).toBe("contact");
  expect(store.opened[0]?.initialStructuredFields).toEqual({
    firstName: "Ada",
  });
  expect(store.opened[0]?.initialRows).toEqual([
    { recordType: "postalAddress", street: "2 Second St" },
    { recordType: "postalAddress", street: "1 First St" },
  ]);
});

test("a copy does not name an avatar photo it does not hold", async () => {
  const store = harness();

  await store.save({
    ...CONTACT,
    structuredFields: {
      ...CONTACT.structuredFields,
      [AVATAR_PHOTO_FIELD]: "contact-photos-1",
    },
  });

  // Attachments are not copied, so neither is the field that points at one.
  expect(store.opened[0]?.initialStructuredFields).toEqual({
    firstName: "Ada",
  });
});

test("a contact's copy is not bound to the account the original names", async () => {
  const store = harness();
  const bound = {
    encapsulationPublicKey: "a-key-from-the-past-version",
    firstName: "Ada",
    isSelf: "0",
    userId: "user-ada",
  };

  await store.save({ ...CONTACT, structuredFields: bound });
  // Contacts finds a person's contact by user id: the copy must not answer.
  expect(store.opened[0]?.initialStructuredFields).toEqual({
    firstName: "Ada",
  });

  // The names mean nothing on another kind, whose fields are its own.
  await store.save({
    ...CONTACT,
    documentKind: ENV_FILE_DOCUMENT_KIND,
    structuredFields: bound,
  });
  expect(store.opened[1]?.initialStructuredFields).toEqual(bound);
});

test("a note is never opened with structured fields or rows", async () => {
  const store = harness();
  // Whatever a note version projects, a store refuses to open a note
  // with fields, and a note has no rows to hold.
  await store.save({
    ...NOTE,
    rows: CONTACT.rows,
    structuredFields: { firstName: "Ada" },
  });

  expect(store.opened[0]?.initialStructuredFields).toEqual({});
  expect(store.opened[0]?.initialRows).toEqual([]);
});

const NOT_READY = [{ initialized: false }, { ready: false }, { throws: true }];

test("a copy that could not be created is null and asks for no sync", async () => {
  for (const options of NOT_READY) {
    for (const loadDocumentSummary of NO_SUMMARY) {
      const store = harness(options);

      const copy = await store.save(NOTE, loadDocumentSummary);

      expect(copy).toBeNull();
      expect(store.events).toEqual(["initialized"]);
    }
  }
});

test("a copy left behind by a store that did not become ready is reported", async () => {
  for (const options of NOT_READY) {
    const store = harness(options);

    // Opening committed the record before it failed.
    const copy = await store.save(NOTE, store.recordedSummary);

    // Reported, so it is listed and not saved a second time, and synced.
    expect(copy).toBe(SUMMARY);
    expect(store.events).toEqual(["initialized", "summary:copy-1", "sync"]);
  }
});

test("a created copy is reported even when its summary cannot be read", async () => {
  for (const loadDocumentSummary of NO_SUMMARY) {
    const store = harness();

    const copy = await store.save(NOTE, loadDocumentSummary);

    expect(copy).toMatchObject({
      containerId: "folder-1",
      documentId: null,
      documentKind: "note",
      id: "copy-1",
      title: "from the store",
    });
    expect(store.events).toEqual(["initialized", "sync"]);
  }
});
