import { sameDocumentAttachments } from "../../../data/documents/documentConstants";
import { sameDocumentRows } from "../../../data/documents/documentRowList";
import type { DocumentSnapshot } from "../types";

function shallowEqualRecord<Value>(
  left: Readonly<Record<string, Value>>,
  right: Readonly<Record<string, Value>>,
): boolean {
  let leftKeyCount = 0;
  for (const key in left) {
    if (!Object.hasOwn(left, key)) continue;

    leftKeyCount += 1;
    if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) {
      return false;
    }
  }

  let rightKeyCount = 0;
  for (const key in right) {
    if (Object.hasOwn(right, key)) {
      rightKeyCount += 1;
    }
  }

  return leftKeyCount === rightKeyCount;
}

function sameValidationIssues(
  left: DocumentSnapshot["fieldValidationIssues"],
  right: DocumentSnapshot["fieldValidationIssues"],
): boolean {
  return (
    left.length === right.length &&
    left.every((issue, index) => {
      const nextIssue = right[index];
      return (
        nextIssue !== undefined &&
        issue.field === nextIssue.field &&
        issue.message === nextIssue.message &&
        Object.is(issue.value, nextIssue.value)
      );
    })
  );
}

export function areDocumentSnapshotsEqual(
  left: DocumentSnapshot,
  right: DocumentSnapshot,
): boolean {
  return (
    sameDocumentAttachments(left.attachments, right.attachments) &&
    shallowEqualRecord(
      left.attachmentStatusBySlotId,
      right.attachmentStatusBySlotId,
    ) &&
    shallowEqualRecord(
      left.attachmentStorageKeyBySlotId,
      right.attachmentStorageKeyBySlotId,
    ) &&
    left.canAttach === right.canAttach &&
    left.canWrite === right.canWrite &&
    left.currentAuthorId === right.currentAuthorId &&
    left.documentId === right.documentId &&
    left.documentKind === right.documentKind &&
    left.icon === right.icon &&
    left.seedTag === right.seedTag &&
    left.versionVector === right.versionVector &&
    left.effectiveAccessLevel === right.effectiveAccessLevel &&
    sameValidationIssues(
      left.fieldValidationIssues,
      right.fieldValidationIssues,
    ) &&
    left.ready === right.ready &&
    sameDocumentRows(left.rows, right.rows) &&
    shallowEqualRecord(left.structuredFields, right.structuredFields) &&
    left.text === right.text &&
    left.title === right.title &&
    left.syncing === right.syncing
  );
}
