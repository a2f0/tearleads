import type {
  EngineSliceParamsMap,
  EngineSliceStateMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import {
  type OptionalEngineSliceOptions,
  useOptionalEngineSlice,
} from "../../providers/engine/useEngineSlice";

/**
 * Projects Rust `"contacts"` slice summaries into {@link ContactEntry} rows
 * matching the legacy SQLite contact projection shape.
 */
export function mapEngineContactsToEntries(
  contacts: EngineSliceStateMap["contacts"]["contacts"],
  canWrite: boolean,
): ReadonlyArray<ContactEntry> {
  return contacts.map((contact) => {
    const birthday = contact.birthday.trim();
    return {
      ...(birthday.length > 0 ? { birthday } : {}),
      canWrite,
      documentId: contact.documentId,
      encapsulationPublicKey: contact.encapsulationPublicKey,
      firstName: contact.firstName.trim(),
      id: contact.localId,
      isSelf: contact.isSelf,
      lastName: contact.lastName.trim(),
      nickname: contact.nickname.trim(),
      userId: contact.userId,
    };
  });
}

/**
 * Subscribes to the live SQLite-backed Rust `"contacts"` ViewModel slice when
 * `EngineProvider` has an open `EngineClient`, or returns `null` in legacy mode.
 */
export function useContactsEngineSlice(
  params?: EngineSliceParamsMap["contacts"],
  options?: OptionalEngineSliceOptions,
): EngineSliceView<"contacts"> | null {
  return useOptionalEngineSlice("contacts", params, options);
}
