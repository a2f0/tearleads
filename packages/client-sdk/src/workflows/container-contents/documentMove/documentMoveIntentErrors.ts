import { DocumentMoveIntentRepository } from "../../../data/persistence/container-contents/documentMoveIntentPersistence";
import type { SyncRefusalCode } from "../../../data/sync/syncAttention";
import type { ContainerContentsWorkflowRuntime } from "../runtime";

export async function recordPendingDocumentMoveIntentError(input: {
  blocked?: boolean | undefined;
  code?: SyncRefusalCode | null | undefined;
  denied?: boolean | undefined;
  documentId: string;
  expectedIntentId?: string | undefined;
  expectedUpdatedAt?: string | undefined;
  isCurrent: () => boolean;
  message: string;
  state: { runtime: ContainerContentsWorkflowRuntime };
  unavailable?: boolean | undefined;
}): Promise<boolean> {
  if (!input.isCurrent()) return false;
  await new DocumentMoveIntentRepository(
    input.state.runtime.infra.execSql,
  ).recordMoveIntentError({
    blocked: input.blocked,
    code: input.code,
    denied: input.denied,
    documentId: input.documentId,
    expectedIntentId: input.expectedIntentId,
    expectedUpdatedAt: input.expectedUpdatedAt,
    message: input.message,
    stillCurrent: input.isCurrent,
    unavailable: input.unavailable,
  });
  return input.isCurrent();
}
