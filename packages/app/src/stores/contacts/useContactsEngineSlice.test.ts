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
