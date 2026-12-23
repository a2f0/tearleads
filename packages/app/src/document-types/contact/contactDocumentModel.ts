import {
  type ContactDocumentFields,
  readContactFieldsFromRecord,
} from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import { isTruthyStructuredField } from "@tearleads/app-domain/document-types/shared/documentFieldUtils";
import type { DocumentRow } from "@tearleads/client-sdk";
import type { ServerCopy } from "../../stores/documents/serverCopy";
import type { DocumentAvatarRef } from "../shared/avatar/documentAvatarRef";

export interface ContactEntry {
  // Present only when the contact's document store reports a bound avatar
  // attachment. Entries loaded from the SQLite projection omit it (attachments
  // live only in the document store); consumers render a silhouette either way.
  avatar?: DocumentAvatarRef | undefined;
  // Optional ISO date (`YYYY-MM-DD`); omitted when empty.
  birthday?: string | undefined;
  canWrite?: boolean | undefined;
  documentId?: string | null | undefined;
  // Both are only known while the contact is open, and are of one moment.
  rows?: ReadonlyArray<DocumentRow> | undefined;
  serverCopy?: ServerCopy | undefined;
  encapsulationPublicKey: string | null;
  firstName: string;
  id: string;
  isSelf: boolean;
  lastName: string;
  // Nullable: a contact may simply have no nickname. Consumers must treat an
  // absent nickname the same as an empty one (e.g. `(entry.nickname ?? "")`).
  nickname: string | null;
  userId: string | null;
}

export interface ContactEntryPatch {
  birthday?: string | undefined;
  encapsulationPublicKey?: string | null | undefined;
  firstName?: string | undefined;
  isSelf?: boolean | undefined;
  lastName?: string | undefined;
  nickname?: string | undefined;
  userId?: string | null | undefined;
}

export function getContactDisplayName(entry: ContactEntry): string {
  const nickname = (entry.nickname ?? "").trim();
  if (nickname.length > 0) {
    return nickname;
  }

  return `${entry.firstName} ${entry.lastName}`.trim();
}

function normalizeOptionalString(value: string | null | undefined): string {
  return value?.trim() ?? "";
}

/**
 * The fields that bind a contact to an account: whose it is, their key, and
 * whether it is the viewer. Contacts finds a person's contact by `userId`, so
 * a contact made from another's content must not carry them.
 */
export const CONTACT_ACCOUNT_FIELDS: ReadonlyArray<string> = [
  "encapsulationPublicKey",
  "isSelf",
  "userId",
] satisfies ReadonlyArray<keyof ContactDocumentFields>;

export function contactFieldsToEntry(
  id: string,
  fields: ContactDocumentFields,
  options: {
    avatar?: DocumentAvatarRef | null | undefined;
    canWrite?: boolean | undefined;
    documentId?: string | null | undefined;
    rows?: ReadonlyArray<DocumentRow> | undefined;
    serverCopy?: ServerCopy | undefined;
  } = {},
): ContactEntry {
  const userId = normalizeOptionalString(fields.userId);
  const encapsulationPublicKey = normalizeOptionalString(
    fields.encapsulationPublicKey,
  );

  const birthday = fields.birthday.trim();

  return {
    ...(options.avatar ? { avatar: options.avatar } : {}),
    ...(birthday.length > 0 ? { birthday } : {}),
    canWrite: options.canWrite ?? true,
    documentId: options.documentId,
    rows: options.rows,
    serverCopy: options.serverCopy,
    encapsulationPublicKey:
      encapsulationPublicKey.length > 0 ? encapsulationPublicKey : null,
    firstName: fields.firstName.trim(),
    id,
    isSelf: isTruthyStructuredField(fields.isSelf),
    lastName: fields.lastName.trim(),
    nickname: fields.nickname.trim(),
    userId: userId.length > 0 ? userId : null,
  };
}

export function contactEntryToStructuredFieldPatch(
  patch: ContactEntryPatch,
): Record<string, string | undefined> {
  return {
    ...(patch.birthday === undefined
      ? {}
      : { birthday: patch.birthday.trim() }),
    ...(patch.encapsulationPublicKey === undefined
      ? {}
      : {
          encapsulationPublicKey:
            normalizeOptionalString(patch.encapsulationPublicKey) || undefined,
        }),
    ...(patch.firstName === undefined
      ? {}
      : { firstName: patch.firstName.trim() }),
    ...(patch.isSelf === undefined ? {} : { isSelf: patch.isSelf ? "1" : "0" }),
    ...(patch.lastName === undefined
      ? {}
      : { lastName: patch.lastName.trim() }),
    ...(patch.nickname === undefined
      ? {}
      : { nickname: patch.nickname.trim() }),
    ...(patch.userId === undefined
      ? {}
      : { userId: normalizeOptionalString(patch.userId) || undefined }),
  };
}

export function readContactFields(
  fields: Readonly<Record<string, unknown>>,
): ContactDocumentFields {
  return readContactFieldsFromRecord(fields).fields;
}
