import type { DocumentRow } from "@tearleads/client-sdk";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import { sameDocumentAvatarRef } from "../../document-types/shared/avatar/documentAvatarRef";
import { sameFields, sameItems } from "../../utils/equality";
import { sameServerCopy } from "../documents/serverCopy";

const contactCollator = new Intl.Collator(undefined, { sensitivity: "base" });

function compareContactText(left: string, right: string): number {
  return contactCollator.compare(left, right);
}

function compareNullableContactText(
  left: string | null,
  right: string | null,
): number {
  return compareContactText(left ?? "", right ?? "");
}

function getContactSortName(entry: ContactEntry): string {
  const nickname = (entry.nickname ?? "").trim();
  if (nickname.length > 0) {
    return nickname;
  }

  return `${entry.lastName.trim()} ${entry.firstName.trim()}`.trim();
}

export function sortContactEntries(
  entries: ReadonlyArray<ContactEntry>,
): ContactEntry[] {
  return [...entries].sort((left, right) => {
    return (
      compareContactText(getContactSortName(left), getContactSortName(right)) ||
      compareContactText(left.lastName, right.lastName) ||
      compareContactText(left.firstName, right.firstName) ||
      compareNullableContactText(left.userId, right.userId) ||
      compareContactText(left.id, right.id)
    );
  });
}

function sameRowRecord<T>(
  left: Record<string, T>,
  right: Record<string, T>,
): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
  );
}

const sameContactRow = sameFields<DocumentRow>({
  createdAt: "identical",
  createdBy: "identical",
  createdByPeer: "identical",
  fieldEditors: sameRowRecord,
  fields: sameRowRecord,
  id: "identical",
  updatedAt: "identical",
  updatedBy: "identical",
  updatedByPeer: "identical",
});

export function sameContactEntry(
  left: ContactEntry,
  right: ContactEntry,
): boolean {
  return (
    left.id === right.id &&
    left.documentId === right.documentId &&
    sameServerCopy(left.serverCopy, right.serverCopy) &&
    sameItems(left.rows, right.rows, sameContactRow) &&
    (left.canWrite !== false) === (right.canWrite !== false) &&
    left.firstName === right.firstName &&
    left.lastName === right.lastName &&
    left.nickname === right.nickname &&
    (left.birthday ?? "") === (right.birthday ?? "") &&
    left.userId === right.userId &&
    left.encapsulationPublicKey === right.encapsulationPublicKey &&
    left.isSelf === right.isSelf &&
    sameDocumentAvatarRef(left.avatar, right.avatar)
  );
}
