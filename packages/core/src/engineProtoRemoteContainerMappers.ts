import { toRequiredBigInt } from "./engineProtoDocumentShared";
import { decodeSecretBytes } from "./engineProtoRemoteAuthShared";
import {
  assertNeverOperation,
  copyOptStringFields,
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
    case "create":
      req.operation = RemoteContainerMutationOperation.CREATE;
      req.parentProjectionJson = JSON.stringify(input.parentProjection);
      copyOptStringFields(req, input, [
        "containerId",
        "metadataDocumentId",
        "systemSlot",
      ]);
      if (input.initialGroupGrants != null) {
        req.initialGroupGrants = input.initialGroupGrants.map((g) => ({
          accessLevel: g.accessLevel,
          principalId: g.principalId,
        }));
      }
      return;
    case "move":
      req.operation = RemoteContainerMutationOperation.MOVE;
      req.adoptAppliedMove = input.adoptAppliedMove ?? false;
      if (input.sourceProjection != null) {
        req.sourceProjectionJson = JSON.stringify(input.sourceProjection);
      }
      if (input.destProjection != null) {
        req.destProjectionJson = JSON.stringify(input.destProjection);
      }
      copyOptStringFields(req, input, ["containerId", "destinationParentId"]);
      return;
    case "rekey":
      req.operation = RemoteContainerMutationOperation.REKEY;
      req.projectionJson = JSON.stringify(input.projection);
      if (input.keyringEntriesOverride == null) return;
      req.hasKeyringEntriesOverride = true;
      req.keyringEntriesOverride = input.keyringEntriesOverride.map(
        (entry) => ({
          containerKeyEpochId: entry.containerKeyEpochId,
          keyMaterial: decodeSecretBytes(
            entry.keyMaterialBase64,
            "keyringEntriesOverride.keyMaterialBase64",
            secrets,
          ),
        }),
      );
      return;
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
