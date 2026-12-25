import type {
  EngineSliceParamsMap,
  EngineSliceStateMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { useMemo } from "react";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import type { DocumentAvatarRef } from "../../document-types/shared/avatar/documentAvatarRef";
import {
  type OptionalEngineSliceOptions,
  useOptionalEngineSlice,
} from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";

type ProjectedContactAvatar =
  EngineSliceStateMap["contacts"]["contacts"][number]["avatar"];

export function toContactAvatarRef(
  avatar: ProjectedContactAvatar,
): DocumentAvatarRef | undefined {
  return avatar
    ? {
        byteLength: avatar.byteLength,
        mimeType: avatar.mimeType,
        storageKey: avatar.storageKey,
      }
    : undefined;
}

/**
 * Projects Rust `"contacts"` slice summaries into {@link ContactEntry} rows
 * matching the legacy SQLite contact projection shape, carrying projected row
 * avatars and preserving per-document `rows`, `avatar`, and `serverCopy`
 * hydrated by open contact document stores.
 * The slice can know an id before or after the open document does, so its
 * `documentId` says nothing about those rows.
 */
export function mapEngineContactsToEntries(
  contacts: EngineSliceStateMap["contacts"]["contacts"],
  canWrite: boolean,
  storeEntries?: ReadonlyArray<ContactEntry> | undefined,
): ReadonlyArray<ContactEntry> {
  const storeById = storeEntries
    ? new Map(storeEntries.map((entry) => [entry.id, entry]))
    : null;
  return contacts.map((contact) => {
    const birthday = contact.birthday.trim();
    const hydrated = storeById?.get(contact.localId);
    // An open contact document store (`rows !== undefined`) is authoritative
    // for live avatar edits/removals; otherwise prefer the live projected row.
    const avatar =
      hydrated?.rows !== undefined
        ? hydrated.avatar
        : contact.avatar !== undefined
          ? toContactAvatarRef(contact.avatar)
          : hydrated?.avatar;
    return {
      ...(avatar !== undefined ? { avatar } : {}),
      ...(birthday.length > 0 ? { birthday } : {}),
      canWrite: canWrite && contact.effectiveAccessLevel !== "read",
      documentId: contact.documentId,
      encapsulationPublicKey: contact.encapsulationPublicKey,
      firstName: contact.firstName.trim(),
      id: contact.localId,
      isSelf: contact.isSelf,
      lastName: contact.lastName.trim(),
      nickname: contact.nickname.trim(),
      ...(hydrated?.rows !== undefined ? { rows: hydrated.rows } : {}),
      ...(hydrated?.serverCopy !== undefined
        ? { serverCopy: hydrated.serverCopy }
        : {}),
      userId: contact.userId,
    };
  });
}

/**
 * Subscribes to the live SQLite-backed Rust `"contacts"` ViewModel slice when
 * `EngineProvider` has an open `EngineClient`, or returns `null` in legacy mode.
 */
function useContactsEngineSlice(
  params?: EngineSliceParamsMap["contacts"],
  options?: OptionalEngineSliceOptions,
): EngineSliceView<"contacts"> | null {
  return useOptionalEngineSlice("contacts", params, options);
}

export function useContactsEngineState(input: {
  readonly contactsContainerId: string | null;
  readonly containerContentsReady: boolean;
}) {
  const engineClient = useIdentityEngineClient();
  const contactsSliceParams = useMemo<
    EngineSliceParamsMap["contacts"] | undefined
  >(
    () =>
      input.contactsContainerId
        ? { containerId: input.contactsContainerId }
        : undefined,
    [input.contactsContainerId],
  );
  // If a ready legacy tree has no Contacts container yet, avoid querying every
  // container unfiltered; in rust-engine mode (legacy tree disabled/unready),
  // subscribe without a legacy container id so Rust contacts still populate.
  const engineSlice = useContactsEngineSlice(contactsSliceParams, {
    enabled:
      input.contactsContainerId !== null || !input.containerContentsReady,
  });
  return { engineClient, engineSlice };
}
