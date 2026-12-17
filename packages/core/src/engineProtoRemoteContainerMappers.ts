import { toRequiredBigInt } from "./engineProtoDocumentShared";
import { decodeSecretBytes } from "./engineProtoRemoteAuthShared";
import {
  copyOptStringFields,
  createRemoteWorkflowBuilder,
  type ProtoInit,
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

function applyCreds(
  req: ContainerMutationReqInit,
  input: Parameters<typeof encodeCredentialBundleFields>[0],
  secrets: Uint8Array[],
): void {
  Object.assign(req, encodeCredentialBundleFields(input, secrets));
}

export const buildRemoteContainerMutationRequest = createRemoteWorkflowBuilder<
  RemoteContainerMutationOperation,
  ContainerMutationReqInit,
  EngineRemoteContainerMutationInput
>(
  RemoteContainerMutationOperation,
  "remoteContainerMutation operation",
  (base): ContainerMutationReqInit => base,
  {
    create(req, input, secrets) {
      applyCreds(req, input, secrets);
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
    },
    move(req, input, secrets) {
      applyCreds(req, input, secrets);
      req.adoptAppliedMove = input.adoptAppliedMove ?? false;
      if (input.sourceProjection != null) {
        req.sourceProjectionJson = JSON.stringify(input.sourceProjection);
      }
      if (input.destProjection != null) {
        req.destProjectionJson = JSON.stringify(input.destProjection);
      }
      copyOptStringFields(req, input, ["containerId", "destinationParentId"]);
    },
    recoverDetachedAttachments(req, input) {
      req.attachments = input.attachments.map((att) => ({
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
      req.documentId = input.documentId;
      req.localId = input.localId;
    },
    rekey(req, input, secrets) {
      applyCreds(req, input, secrets);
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
    },
    revoke(req, input, secrets) {
      applyCreds(req, input, secrets);
      req.projectionJson = JSON.stringify(input.projection);
      req.subjectId = input.subjectId;
      req.subjectType = input.subjectType;
    },
    share(req, input, secrets) {
      applyCreds(req, input, secrets);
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
    },
    verifyDocumentHistory(req, input) {
      req.documentId = input.documentId;
      req.localId = input.localId;
      if (input.appKind != null) req.appKind = input.appKind;
    },
  },
);
