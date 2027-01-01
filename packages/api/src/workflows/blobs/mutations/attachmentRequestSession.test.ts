import { expect, test } from "bun:test";
import {
  readBindRequestSession,
  readDetachRequestSession,
} from "./attachmentRequestSession";
import { BlobMutationError } from "./types";

const claims = {
  bindingId: "binding",
  blobId: "blob",
  documentId: "document",
  documentManifestHash: "document-manifest-hash",
  slotId: "front",
};

const event = {
  version: 1,
  eventId: "event",
  objectKind: "blob",
  objectId: "blob",
  organizationId: "organization",
  previousManifestHash: null,
  dependencyManifestHashes: ["document-manifest-hash"],
  bodyHash: "body-hash",
  signerUserId: "user",
  signerDeviceId: "device",
  signerKeyFingerprint: "fingerprint",
  signedAt: "2027-01-01T00:00:00.000Z",
  signature: "signature",
};

interface Changes {
  readonly body?: Record<string, unknown>;
  readonly event?: Record<string, unknown>;
}

function readBind(changes: Changes = {}) {
  return readBindRequestSession({
    blobId: "blob",
    request: {
      body: { ...claims, expectedBindingId: null, ...changes.body },
      event: { ...event, eventType: "attachment.bind", ...changes.event },
    },
    userId: "user",
  });
}

function readDetach(changes: Changes = {}) {
  return readDetachRequestSession({
    bindingId: "binding",
    blobId: "blob",
    request: {
      body: { ...claims, ...changes.body },
      event: { ...event, eventType: "attachment.detach", ...changes.event },
    },
    userId: "user",
  });
}

function refusal(read: () => unknown): (number | string)[] | null {
  try {
    read();
  } catch (error) {
    if (error instanceof BlobMutationError) {
      return [error.status, error.message];
    }
    throw error;
  }
  return null;
}

test("an attachment request is read with its event and its claims", () => {
  expect(readBind()).toMatchObject({
    bindBody: { bindingId: "binding", eventType: "attachment.bind" },
    event: { eventId: "event", eventType: "attachment.bind" },
  });
  expect(readDetach()).toMatchObject({
    detachBody: { bindingId: "binding", eventType: "attachment.detach" },
    event: { eventId: "event", eventType: "attachment.detach" },
  });
});

test.each([
  ["another user's event", { signerUserId: "other" }, 403, "Forbidden"],
  [
    "an event of another purpose",
    { eventType: "document.link" },
    400,
    "Unexpected attachment event type",
  ],
  [
    "an event of another kind",
    { objectKind: "document" },
    400,
    "Blob id mismatch",
  ],
  ["an event of another blob", { objectId: "other" }, 400, "Blob id mismatch"],
])("bind and detach refuse %s", (_name, changed, status, message) => {
  expect(refusal(() => readBind({ event: changed }))).toEqual([
    status,
    message,
  ]);
  expect(refusal(() => readDetach({ event: changed }))).toEqual([
    status,
    message,
  ]);
});

test("bind and detach refuse each other's event", () => {
  const refused = [400, "Unexpected attachment event type"];
  expect(
    refusal(() => readBind({ event: { eventType: "attachment.detach" } })),
  ).toEqual(refused);
  expect(
    refusal(() => readDetach({ event: { eventType: "attachment.bind" } })),
  ).toEqual(refused);
});

test("the signed claims must name the blob and binding of the route", () => {
  expect(refusal(() => readBind({ body: { blobId: "other" } }))).toEqual([
    400,
    "Blob id mismatch",
  ]);
  for (const body of [{ blobId: "other" }, { bindingId: "other" }]) {
    expect(refusal(() => readDetach({ body }))).toEqual([
      400,
      "Attachment binding mismatch",
    ]);
  }
});
