import { expect, test } from "bun:test";
import {
  rowsWrittenBy,
  versionOf,
} from "../../../test/helpers/attributionReads";
import {
  contactFieldsToEntry,
  readContactFields,
} from "../../document-types/contact/contactDocumentModel";
import { serverCopyOf } from "../documents/serverCopy";
import { mapEngineContactsToEntries } from "./useContactsEngineSlice";

const inSlice = {
  birthday: "",
  containerId: "contacts",
  documentId: null as string | null,
  effectiveAccessLevel: "admin",
  encapsulationPublicKey: null,
  firstName: "Katherine",
  isSelf: false,
  lastName: "",
  localId: "contact",
  nickname: "",
  updatedAt: "",
  userId: null,
};

test.each([
  { inDocument: "sent", inList: null },
  { inDocument: null, inList: "sent" },
])(
  "a contact's rows go with what their own document says: %o",
  ({ inDocument, inList }) => {
    const rows = rowsWrittenBy("7");
    const serverCopy = serverCopyOf({
      documentId: inDocument,
      hasPendingLocalWrites: false,
      ready: true,
      syncing: false,
      versionVector: versionOf(["7", 5]),
    });
    const open = contactFieldsToEntry("contact", readContactFields({}), {
      documentId: inDocument,
      rows,
      serverCopy,
    });
    const [entry] = mapEngineContactsToEntries(
      [{ ...inSlice, documentId: inList }],
      true,
      [open],
    );
    expect(entry).toMatchObject({ documentId: inList, rows, serverCopy });
  },
);

test("a contact that is not open says nothing of the server", () => {
  const [entry] = mapEngineContactsToEntries([inSlice], true, []);
  expect(entry?.serverCopy).toBeUndefined();
});

test("unopened contacts carry their projected row avatar and open stores stay authoritative", () => {
  const projectedAvatar = {
    blobId: "blob-1",
    byteLength: 4096,
    mimeType: "image/webp",
    storageKey: "key-projected",
  };
  const [unopened] = mapEngineContactsToEntries(
    [{ ...inSlice, avatar: projectedAvatar }],
    true,
    [],
  );
  expect(unopened?.avatar).toEqual({
    byteLength: 4096,
    mimeType: "image/webp",
    storageKey: "key-projected",
  });

  // An unhydrated store entry (rows === undefined) defers to live slice updates.
  const stalePlaceholder = contactFieldsToEntry(
    "contact",
    readContactFields({}),
    {
      avatar: {
        byteLength: 1024,
        mimeType: "image/png",
        storageKey: "key-stale",
      },
    },
  );
  const [detached] = mapEngineContactsToEntries(
    [{ ...inSlice, avatar: null }],
    true,
    [stalePlaceholder],
  );
  expect(detached?.avatar).toBeUndefined();

  // An open document store (rows !== undefined) overrides the projected avatar,
  // including when the user clears the avatar before the slice re-reads.
  const openCleared = contactFieldsToEntry("contact", readContactFields({}), {
    rows: rowsWrittenBy("7"),
  });
  const [cleared] = mapEngineContactsToEntries(
    [{ ...inSlice, avatar: projectedAvatar }],
    true,
    [openCleared],
  );
  expect(cleared?.avatar).toBeUndefined();

  const liveAvatar = {
    byteLength: 2048,
    mimeType: "image/jpeg",
    storageKey: "key-live",
  };
  const openEdited = contactFieldsToEntry("contact", readContactFields({}), {
    avatar: liveAvatar,
    rows: rowsWrittenBy("7"),
  });
  const [edited] = mapEngineContactsToEntries(
    [{ ...inSlice, avatar: projectedAvatar }],
    true,
    [openEdited],
  );
  expect(edited?.avatar).toEqual(liveAvatar);
});
