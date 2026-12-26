import { expect, mock, spyOn, test } from "bun:test";
import type {
  ContainerMutationRequest,
  DocumentLinkSetMutationRequest,
} from "@tearleads/validators/request";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import {
  createDocumentMutationCreatedEvent,
  createDocumentPurgeEvent,
  createDocumentUpdateCreatedEvent,
  publishDocumentMutationCreatedEvent,
  publishDocumentPurgeEvent,
  publishDocumentSyncContainerRekeyEvents,
  publishDocumentUpdateCreatedEvent,
} from "./mutationEvents";

const ORIGIN = { sessionId: "session-1", userId: "user-1" };

function mutationRequest(
  targetContainerId: string,
): DocumentLinkSetMutationRequest {
  return {
    targetContainerPathRefs: [
      { containerId: targetContainerId, manifestHash: "manifest-hash" },
    ],
  } as unknown as DocumentLinkSetMutationRequest;
}

async function expectPublishFailureSwallowed(
  run: (publish: () => Promise<void>) => Promise<void>,
  expectedMessage: string,
): Promise<void> {
  const publish = mock(async () => {
    throw new Error("broker unavailable");
  });
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await expect(run(publish)).resolves.toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expectedMessage, expect.any(Error));
  } finally {
    errorSpy.mockRestore();
  }
}

test("document mutation events scope link and unlink to the prior/current union", () => {
  expect(
    createDocumentMutationCreatedEvent({
      documentId: "document-1",
      eventType: "document.link",
      linkedContainerIds: ["root", "trash", "trash"],
      origin: ORIGIN,
      request: mutationRequest("trash"),
    }),
  ).toEqual({
    type: "document_mutation_created",
    containerIds: ["root", "trash"],
    documentId: "document-1",
    eventType: "document.link",
    origin: ORIGIN,
  });

  expect(
    createDocumentMutationCreatedEvent({
      documentId: "document-1",
      eventType: "document.unlink",
      origin: ORIGIN,
      request: mutationRequest("root"),
      linkedContainerIds: ["trash"],
    }),
  ).toEqual({
    type: "document_mutation_created",
    containerIds: ["root", "trash"],
    documentId: "document-1",
    eventType: "document.unlink",
    origin: ORIGIN,
  });
});

test.each([
  {
    expectedMessage: "Failed to publish document mutation event:",
    name: "document mutations remain successful when realtime publication fails",
    run: (publish: () => Promise<void>) =>
      publishDocumentMutationCreatedEvent({
        documentId: "document-1",
        eventType: "document.unlink",
        linkedContainerIds: ["trash"],
        origin: ORIGIN,
        publish,
        request: mutationRequest("root"),
      }),
  },
  {
    expectedMessage: "Failed to publish document purge event:",
    name: "document purge remains successful when realtime publication fails",
    run: (publish: () => Promise<void>) =>
      publishDocumentPurgeEvent({
        containerIds: ["trash"],
        documentId: "document-1",
        origin: ORIGIN,
        publish,
      }),
  },
])("$name", ({ expectedMessage, run }) =>
  expectPublishFailureSwallowed(run, expectedMessage),
);

test("document updates publish a lossy document update hint", async () => {
  const event = createDocumentUpdateCreatedEvent({
    documentId: "document-1",
    containerIds: ["trash", "root"],
    origin: ORIGIN,
    updateIds: ["update-1"],
  });
  expect(event).toEqual({
    type: "document_update_created",
    containerIds: ["trash", "root"],
    documentId: "document-1",
    updateIds: ["update-1"],
    origin: ORIGIN,
  });

  await expectPublishFailureSwallowed(
    (publish) =>
      publishDocumentUpdateCreatedEvent({
        documentId: "document-1",
        containerIds: ["root"],
        origin: ORIGIN,
        publish,
        updateIds: ["update-1"],
      }),
    "Failed to publish document update event:",
  );
});

// A rekey rotates key material without changing membership, so it must not
// evict every descendant subscriber of the rekeyed container (#2278).
test("inline document rekeys publish a container hint without evicting subscribers", async () => {
  const events: Record<string, unknown>[] = [];
  await publishDocumentSyncContainerRekeyEvents({
    containerRekeys: [
      {
        request: {
          body: { eventType: "container.rekey" },
        } as unknown as ContainerMutationRequest,
        response: {
          containerId: "container-1",
          parentId: null,
          updatedAt: "2026-09-02T12:00:00.000Z",
        } as unknown as ContainerMutationResponse,
      },
    ],
    origin: ORIGIN,
    publish: async (event) => {
      events.push(event);
    },
  });

  expect(events).toEqual([
    {
      type: "container_mutation_created",
      containerId: "container-1",
      eventType: "container.rekey",
      origin: ORIGIN,
      parentId: null,
      updatedAt: "2026-09-02T12:00:00.000Z",
    },
  ]);
});

test("document purge events carry every tombstone container and origin", () => {
  expect(
    createDocumentPurgeEvent({
      containerIds: ["trash-b", "trash-a", "trash-b"],
      documentId: "document-1",
      origin: ORIGIN,
    }),
  ).toEqual({
    type: "document_mutation_created",
    containerIds: ["trash-a", "trash-b"],
    documentId: "document-1",
    eventType: "document.purge",
    origin: ORIGIN,
  });
});
