import type {
  EngineSliceParamsMap,
  EngineSliceStateMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { useMemo } from "react";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import { useEngineDeviceEnrollment } from "../../providers/engine/useEngineDeviceEnrollment";
import {
  type OptionalEngineSliceOptions,
  useOptionalEngineSlice,
} from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import { isAwaitingUserEncryptionKeysForRuntime } from "../../providers/system-bootstrap/userEncryptionKeyReadiness";

/**
 * Projects Rust `"contacts"` slice summaries into {@link ContactEntry} rows
 * matching the legacy SQLite contact projection shape, preserving per-document
 * `rows`, `avatar`, and sync flags hydrated by open contact document stores.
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
    return {
      ...(hydrated?.avatar !== undefined ? { avatar: hydrated.avatar } : {}),
      ...(birthday.length > 0 ? { birthday } : {}),
      canWrite,
      documentId: contact.documentId,
      encapsulationPublicKey: contact.encapsulationPublicKey,
      firstName: contact.firstName.trim(),
      id: contact.localId,
      isSelf: contact.isSelf,
      lastName: contact.lastName.trim(),
      nickname: contact.nickname.trim(),
      ...(hydrated?.rows !== undefined ? { rows: hydrated.rows } : {}),
      ...(hydrated?.syncing !== undefined ? { syncing: hydrated.syncing } : {}),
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
  readonly appData: RuntimeSnapshot;
  readonly contactsContainerId: string | null;
  readonly containerContentsReady: boolean;
}) {
  const hostConfig = useOptionalAppHostConfig();
  const engineClient = useIdentityEngineClient();
  const engineEnrollment = useEngineDeviceEnrollment({
    apiBaseUrl: hostConfig?.apiBaseUrl,
    enabled: Boolean(
      engineClient &&
        input.appData.auth.isAuthenticated &&
        input.appData.auth.userId,
    ),
    engineClient,
    userId: input.appData.auth.userId,
  });
  const awaitingUserEncryptionKeys = isAwaitingUserEncryptionKeysForRuntime({
    apiBaseUrl: hostConfig?.apiBaseUrl,
    engineClient,
    engineEnrollment,
    runtime: input.appData,
  });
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
  return { awaitingUserEncryptionKeys, engineClient, engineSlice };
}
