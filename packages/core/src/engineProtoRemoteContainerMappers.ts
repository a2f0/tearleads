import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  assertNeverOperation,
  type ProtoInit,
  runRemoteWorkflowBuilder,
} from "./engineProtoRemoteMappers";
import { encodeCredentialBundleFields } from "./engineProtoSyncMappers";
import type { EngineRemoteContainerMutationInput } from "./engineRemoteWorkflowTypes";
import {
  RemoteContainerMutationOperation,
  type RemoteContainerMutationRequestSchema,
  RemoteShareRecipientKind,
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
    applyContainerCredOps(target, payload, secrets);
  });
}

function applyContainerCredOps(
  req: ContainerMutationReqInit,
  input: Exclude<
    EngineRemoteContainerMutationInput,
    {
      readonly operation:
        | "verifyDocumentHistory"
        | "recoverDetachedAttachments";
    }
  >,
  secrets: Uint8Array[],
): void {
  Object.assign(req, encodeCredentialBundleFields(input, secrets));
  switch (input.operation) {
    case "revoke":
      req.operation = RemoteContainerMutationOperation.REVOKE;
      req.projectionJson = JSON.stringify(input.projection);
      req.subjectId = input.subjectId;
      req.subjectType = input.subjectType;
      return;
    case "share":
      req.operation = RemoteContainerMutationOperation.SHARE;
      req.containerId = input.containerId;
      req.projectionJson = JSON.stringify(input.projection);
      req.recipient =
        input.recipient.kind === "user"
          ? {
              accessLevel: input.recipient.accessLevel,
              kind: RemoteShareRecipientKind.USER,
              subjectId: input.recipient.userId,
            }
          : {
              accessLevel: input.recipient.accessLevel,
              kind: RemoteShareRecipientKind.GROUP,
              subjectId: input.recipient.principalId,
            };
      if (input.readModelCursor != null) {
        req.readModelCursor = input.readModelCursor;
      }
      return;
    default:
      assertNeverOperation("remoteContainerMutation operation", input);
  }
}
