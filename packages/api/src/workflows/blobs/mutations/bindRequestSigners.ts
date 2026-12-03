import {
  outgoingWriteHeaderSigners,
  type RequestSigner,
  requestEventSigner,
  requestHeaderSigner,
} from "../../signerPublicKey";
import type { BindBlobAttachmentInput } from "./types";

/**
 * Every artifact a bind verifies under its signer's key: the bind event, the
 * staged blob's header, and the headers of the document sync it carries.
 */
export function bindRequestSigners(
  request: BindBlobAttachmentInput["request"],
): RequestSigner[] {
  return [
    requestEventSigner(request.event),
    ...(request.stagedBlob
      ? [requestHeaderSigner(request.stagedBlob.writeHeader)]
      : []),
    ...outgoingWriteHeaderSigners(request.documentSync?.outgoingUpdates ?? []),
  ];
}
