import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  assertNeverOperation,
  type ProtoInit,
  runRemoteWorkflowBuilder,
} from "./engineProtoRemoteMappers";
import { encodeAuthorCredentials } from "./engineProtoSyncMappers";
import type { EngineRemoteContainerMutationInput } from "./engineRemoteWorkflowTypes";
import {
  RemoteContainerMutationOperation,
  type RemoteContainerMutationRequestSchema,
} from "./generated/tearleads/engine/v1/remote_pb";

type ContainerMutationReqInit = ProtoInit<
  typeof RemoteContainerMutationRequestSchema
>;

export function buildRemoteContainerMutationRequest(
  input: EngineRemoteContainerMutationInput,
) {
  return runRemoteWorkflowBuilder<
    ContainerMutationReqInit,
    EngineRemoteContainerMutationInput
  >(input, {}, (target, payload, secrets) => {
    if (payload.operation === "verifyDocumentHistory") {
      target.operation =
        RemoteContainerMutationOperation.VERIFY_DOCUMENT_HISTORY;
      target.documentId = payload.documentId;
      target.localId = payload.localId;
      if (payload.appKind != null) target.appKind = payload.appKind;
      return;
    }
    if (payload.operation === "readFolderAccess") {
      target.operation = RemoteContainerMutationOperation.READ_FOLDER_ACCESS;
      target.containerId = payload.containerId;
      return;
    }
    if (payload.operation === "readDocumentAccess") {
      target.operation = RemoteContainerMutationOperation.READ_DOCUMENT_ACCESS;
      target.documentId = payload.documentId;
      return;
    }
    if (payload.operation === "recoverDetachedAttachments") {
      target.operation =
        RemoteContainerMutationOperation.RECOVER_DETACHED_ATTACHMENTS;
      target.attachments = payload.attachments.map((att) => ({
        byteLength: toRequiredBigInt(
          att.byteLength,
          "attachments.byteLength",
          true,
        ),
        contentSha256: att.contentSha256,
        ...(att.mimeType != null ? { mimeType: att.mimeType } : {}),
        name: att.name,
        slotId: att.slotId,
      }));
      target.documentId = payload.documentId;
      target.localId = payload.localId;
      return;
    }
    applyFolderAccess(target, payload, secrets);
  });
}

function applyFolderAccess(
  req: ContainerMutationReqInit,
  input: Extract<
    EngineRemoteContainerMutationInput,
    { readonly operation: "revoke" | "share" }
  >,
  secrets: Uint8Array[],
): void {
  req.author = encodeAuthorCredentials(input.author, secrets);
  req.containerId = input.containerId;
  req.subjectId = input.subjectId;
  switch (input.operation) {
    case "revoke":
      req.operation = RemoteContainerMutationOperation.REVOKE;
      return;
    case "share":
      req.operation = RemoteContainerMutationOperation.SHARE;
      req.accessLevel = input.accessLevel;
      return;
    default:
      assertNeverOperation("remoteContainerMutation operation", input);
  }
}
