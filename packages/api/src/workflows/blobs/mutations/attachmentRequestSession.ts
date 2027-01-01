import type { AccessEvent } from "@tearleads/crypto";
import {
  readBindBodyClaim,
  readBlobEvent,
  readDetachBodyClaim,
} from "./records";
import {
  type BindBlobAttachmentInput,
  BlobMutationError,
  type DetachBlobAttachmentInput,
} from "./types";

/** The request's event, made by this session for this blob and purpose. */
function readAttachmentEvent(
  input: BindBlobAttachmentInput | DetachBlobAttachmentInput,
  expectedEventType: AccessEvent["eventType"],
): AccessEvent {
  const event = readBlobEvent(input.request.event, "Blob event");
  // The session must be the signer's; the key is resolved from the event's
  // own signer fields, where the signature is verified.
  if (event.signerUserId !== input.userId) {
    throw new BlobMutationError("Forbidden", 403);
  }

  if (event.eventType !== expectedEventType) {
    throw new BlobMutationError("Unexpected attachment event type", 400);
  }

  if (event.objectKind !== "blob" || event.objectId !== input.blobId) {
    throw new BlobMutationError("Blob id mismatch", 400);
  }
  return event;
}

export function readBindRequestSession(input: BindBlobAttachmentInput) {
  const bindBody = readBindBodyClaim(input.request.body);
  const event = readAttachmentEvent(input, "attachment.bind");
  if (bindBody.blobId !== input.blobId) {
    throw new BlobMutationError("Blob id mismatch", 400);
  }

  return { bindBody, event };
}

export function readDetachRequestSession(input: DetachBlobAttachmentInput) {
  const detachBody = readDetachBodyClaim(input.request.body);
  const event = readAttachmentEvent(input, "attachment.detach");
  if (
    detachBody.blobId !== input.blobId ||
    detachBody.bindingId !== input.bindingId
  ) {
    throw new BlobMutationError("Attachment binding mismatch", 400);
  }

  return { detachBody, event };
}
