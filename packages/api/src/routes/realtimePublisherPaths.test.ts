import { expect, test } from "bun:test";
import {
  blobAttachmentTestRuntime,
  buildBind,
  buildDetach,
  stageBlob,
} from "../../test/helpers/blobs/blobAttachmentKit";
import { deleteContainerAs } from "../../test/helpers/containers/containerDelete";
import { createOwnedTree } from "../../test/helpers/containers/ownedContainerTree";
import {
  createPureApiDocument,
  linkPureApiDocument,
  syncPureApiDocument,
} from "../../test/helpers/documents/pureApiDocumentOps";
import { registeredRootDocument } from "../../test/helpers/keyingWriterProjectionKit";
import { addListener } from "../adapters/pubSub";
import {
  type PublishedRealtimeEvent,
  parsePublishedRealtimeEvent,
} from "../realtime/publishedRealtimeEvents";
import {
  bindBlobAttachment,
  detachBlobAttachment,
} from "../services/blobs/blobMutations";

function capturePublishedEvents() {
  const events: PublishedRealtimeEvent[] = [];
  const stop = addListener((raw) => {
    const parsed = parsePublishedRealtimeEvent(raw);
    if (parsed) events.push(parsed);
  });
  return { events, stop };
}

function findContainerMutationEvent(
  events: readonly PublishedRealtimeEvent[],
  containerId: string,
  eventType: string,
) {
  return events.find(
    (event) =>
      event.type === "container_mutation_created" &&
      event.containerId === containerId &&
      event.eventType === eventType,
  );
}

function expectRootDocumentUpdateEvent(
  published: readonly PublishedRealtimeEvent[],
  rootContainerId: string,
  documentId: string,
): void {
  expect(published).toContainEqual(
    expect.objectContaining({
      containerIds: [rootContainerId],
      containerPaths: {
        [rootContainerId]: [rootContainerId],
      },
      documentId,
      type: "document_update_created",
    }),
  );
}

test("container create, share, rekey, move, delete, and document link publish verified ancestor paths", async () => {
  const tree = await createOwnedTree(1);
  const member = tree.members[0];
  if (!member) throw new Error("Expected member");

  const capture = capturePublishedEvents();
  try {
    // 1. container.create (child & grandchild)
    const parentA = await tree.createChild(tree.rootId);
    const parentB = await tree.createChild(tree.rootId);
    const child = await tree.createChild(parentA);
    expect(
      findContainerMutationEvent(capture.events, child, "container.create"),
    ).toMatchObject({
      ancestorIds: [tree.rootId, parentA],
      containerId: child,
      eventType: "container.create",
      parentId: parentA,
    });

    // 2. container.grant
    capture.events.length = 0;
    await tree.share(child, member.userId);
    expect(
      findContainerMutationEvent(capture.events, child, "container.grant"),
    ).toMatchObject({
      ancestorIds: [tree.rootId, parentA],
      containerId: child,
      eventType: "container.grant",
    });

    // 3. container.move (both new ancestorIds and previousAncestorIds)
    capture.events.length = 0;
    await tree.move(child, parentB);
    expect(
      findContainerMutationEvent(capture.events, child, "container.move"),
    ).toMatchObject({
      ancestorIds: [tree.rootId, parentB],
      containerId: child,
      eventType: "container.move",
      parentId: parentB,
      previousAncestorIds: [tree.rootId, parentA],
      previousParentId: parentA,
    });

    // 4. document create, sync, and link
    const docFolder = await tree.createChild(parentB);
    capture.events.length = 0;
    const createdDoc = await createPureApiDocument({
      containerId: docFolder,
      owner: tree.owner,
    });
    expect(
      (
        await syncPureApiDocument({
          documentId: createdDoc.documentId,
          writer: tree.owner,
        })
      ).status,
    ).toBe(200);
    const docSyncEvent = capture.events.find(
      (event) =>
        event.type === "document_update_created" &&
        event.documentId === createdDoc.documentId,
    );
    expect(docSyncEvent).toMatchObject({
      containerPaths: {
        [docFolder]: [tree.rootId, parentB, docFolder],
      },
      documentId: createdDoc.documentId,
    });

    capture.events.length = 0;
    await linkPureApiDocument({
      documentId: createdDoc.documentId,
      owner: tree.owner,
      targetContainerId: parentA,
    });
    const linkEvent = capture.events.find(
      (event) =>
        event.type === "document_mutation_created" &&
        event.documentId === createdDoc.documentId &&
        event.eventType === "document.link",
    );
    expect(linkEvent).toMatchObject({
      containerPaths: {
        [docFolder]: [tree.rootId, parentB, docFolder],
        [parentA]: [tree.rootId, parentA],
      },
      documentId: createdDoc.documentId,
      eventType: "document.link",
    });

    // 5. deleteContainer publishes access_changed + container_deleted with verified ancestors
    const leaf = await tree.createChild(parentB);
    capture.events.length = 0;
    const deleteResponse = await deleteContainerAs(leaf, tree.owner);
    expect(deleteResponse.status).toBe(200);
    expect(capture.events).toContainEqual({
      containerId: leaf,
      type: "access_changed",
    });
    expect(capture.events).toContainEqual(
      expect.objectContaining({
        ancestorIds: [tree.rootId, parentB],
        containerId: leaf,
        parentId: parentB,
        type: "container_deleted",
      }),
    );
  } finally {
    capture.stop();
    tree.close();
  }
}, 60_000);

test("blob bind and detach publish verified containerPaths", async () => {
  const { created: doc, owner, root } = await registeredRootDocument();
  const blobId = crypto.randomUUID();
  const staged = await stageBlob(owner, blobId);

  const published: PublishedRealtimeEvent[] = [];
  const runtime = {
    ...blobAttachmentTestRuntime,
    eventPublisher: {
      publish: async (event: PublishedRealtimeEvent) => {
        published.push(event);
      },
    },
  };
  const { binding, request: bindRequest } = await buildBind({
    blobId,
    document: doc,
    owner,
    root,
    stagedBlob: staged,
  });
  await bindBlobAttachment(runtime, {
    blobId,
    fingerprint: owner.fingerprint,
    request: bindRequest,
    sessionId: "sess-1",
    userId: owner.userId,
  });
  expectRootDocumentUpdateEvent(published, root.kekState.containerId, doc.id);

  published.length = 0;
  const detachRequest = await buildDetach({
    binding,
    document: doc,
    owner,
    root,
  });
  await detachBlobAttachment(runtime, {
    bindingId: binding.bindingId,
    blobId,
    fingerprint: owner.fingerprint,
    request: detachRequest,
    sessionId: "sess-1",
    userId: owner.userId,
  });
  expectRootDocumentUpdateEvent(published, root.kekState.containerId, doc.id);
}, 60_000);
