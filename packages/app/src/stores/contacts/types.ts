import type { EngineSliceView } from "@tearleads/client-sdk";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import type { ContactsStore } from "./contactStoreTypes";

export interface ContactsContextValue
  extends Pick<
    ContactsStore,
    | "addContactAddress"
    | "removeContactAddress"
    | "updateContactAddress"
    | "createContact"
    | "importVerifiedUser"
    | "removeContact"
    | "getContactDocumentStore"
    | "updateContact"
  > {
  canWrite: boolean;
  /**
   * Live SQLite-backed Rust `"contacts"` ViewModel slice when `EngineProvider`
   * has an open `EngineClient`, or `null` when running in legacy mode.
   */
  engineSlice: EngineSliceView<"contacts"> | null;
  entries: ReadonlyArray<ContactEntry>;
  ready: boolean;
}
