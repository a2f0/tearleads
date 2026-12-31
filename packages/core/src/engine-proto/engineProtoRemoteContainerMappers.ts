import type { EngineRemoteContainerMutationInput } from "../engine/engineRemoteWorkflowTypes";
import {
  RemoteContainerMutationOperation,
  type RemoteContainerMutationRequestSchema,
} from "../generated/tearleads/engine/v1/remote_pb";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  assertNeverOperation,
  type ProtoInit,
  runRemoteWorkflowBuilder,
} from "./engineProtoRemoteMappers";
import { encodeAuthorCredentials } from "./engineProtoSyncMappers";

type ContainerMutationReqInit = ProtoInit<
  typeof RemoteContainerMutationRequestSchema
>;

function applyReadOrRecoveryOperation(
  target: ContainerMutationReqInit,
  payload: Exclude<
    EngineRemoteContainerMutationInput,
    { readonly operation: "revoke" | "share" }
  >,
): void {
  switch (payload.operation) {
    case "verifyDocumentHistory":
      target.operation =
        RemoteContainerMutationOperation.VERIFY_DOCUMENT_HISTORY;
      target.documentId = payload.documentId;
      target.localId = payload.localId;
      if (payload.appKind != null) target.appKind = payload.appKind;
      return;
    case "readFolderAccess":
      target.operation = RemoteContainerMutationOperation.READ_FOLDER_ACCESS;
      target.containerId = payload.containerId;
      return;
    case "readDocumentAccess":
      target.operation = RemoteContainerMutationOperation.READ_DOCUMENT_ACCESS;
      target.documentId = payload.documentId;
      return;
    case "exportDocumentProvenance":
      target.operation =
        RemoteContainerMutationOperation.EXPORT_DOCUMENT_PROVENANCE;
      target.documentId = payload.documentId;
      if (payload.trustManifestJson != null) {
        target.trustManifestJson = payload.trustManifestJson;
      }
      return;
    case "recoverDetachedAttachments":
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
    default:
      assertNeverOperation("remoteContainerMutation operation", payload);
  }
}

export function buildRemoteContainerMutationRequest(
  input: EngineRemoteContainerMutationInput,
) {
  return runRemoteWorkflowBuilder<
    ContainerMutationReqInit,
    EngineRemoteContainerMutationInput
  >(input, {}, (target, payload, secrets) => {
    if (payload.operation === "share" || payload.operation === "revoke") {
      applyFolderAccess(target, payload, secrets);
      return;
    }
    applyReadOrRecoveryOperation(target, payload);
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
