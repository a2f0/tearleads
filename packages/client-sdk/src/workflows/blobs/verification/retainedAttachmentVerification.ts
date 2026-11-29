import { KeyingVerificationError } from "@tearleads/crypto";
import { readDocumentManifestIdentity } from "../../../data/blobs/attachments/readers";
import { assertBlobContentKeyBundleTargetHash } from "../../../data/blobs/attachments/responses";
import type { DecryptDocumentAttachmentBlobInput } from "../../../data/blobs/attachments/types";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  type DocumentWriterProjectionAuthorization,
  requireProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import { assertAttachmentBindingVerified } from "./attachmentBindingVerification";
import { verifyBlobWriteHeaderTargets } from "./blobWriteHeaderVerification";
import {
  assertBlobWrapScopeVerified,
  needsWriteHeaderAnchorForBlobWrapScope,
} from "./verifiedWrapScope";

/** Retaining an existing envelope does not propagate a key to a new recipient. */
export async function verifyRetainedAttachment(
  input: Omit<
    DecryptDocumentAttachmentBlobInput,
    "encryptedBytes" | "targetSecretKey"
  >,
): Promise<void> {
  const resolveProjectionUserKey = requireProjectionUserKeyResolver(
    input.resolveProjectionUserKey,
    "Retained attachment scope",
  );
  let authorization: DocumentWriterProjectionAuthorization | undefined;
  await assertDocumentWriterProjectionConsistent(input.writerProjection, {
    allowStaleContentKeyBundle: true,
    ...projectionVerificationOptions({
      execSql: input.execSql,
      stillCurrent: input.stillCurrent,
      warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      resolveProjectionUserKey,
    }),
    onVerifiedAuthorization: (value) => {
      authorization = value;
    },
  });
  if (input.binding.contentKeyBundle.blobId !== input.binding.blobId)
    throw new KeyingVerificationError(
      "object_mismatch",
      "Retained attachment bundle names another blob",
    );
  await assertBlobContentKeyBundleTargetHash(input.binding.contentKeyBundle);
  await assertAttachmentBindingVerified({
    ...input,
    authorization,
    resolveProjectionUserKey,
  });
  if (!authorization) throw new Error("Attachment authority is unavailable");
  // Verify the write header lazily only when an inaccessible linked sibling
  // wrap lacks direct history and a head rewrap anchor.
  const verifiedWriteTargets =
    input.binding.writeHeader &&
    input.binding.writeAuthorization &&
    needsWriteHeaderAnchorForBlobWrapScope({
      authorization,
      binding: input.binding,
      documentId: input.expectedDocumentId,
      writerProjection: input.writerProjection,
    })
      ? (
          await verifyBlobWriteHeaderTargets({
            authorization,
            binding: input.binding,
            documentId: input.expectedDocumentId,
            organizationId: readDocumentManifestIdentity(input.writerProjection)
              .organizationId,
            resolveProjectionUserKey,
          })
        ).blobKekTargets
      : undefined;
  assertBlobWrapScopeVerified({
    authorization,
    binding: input.binding,
    documentId: input.expectedDocumentId,
    verifiedWriteTargets,
    writerProjection: input.writerProjection,
  });
}
