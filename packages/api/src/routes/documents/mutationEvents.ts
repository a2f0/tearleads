import type {
  ContainerMutationRequest,
  DocumentLinkSetMutationRequest,
} from "@tearleads/validators/request";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { publishAppliedContainerRekeyEvents } from "../../services/containers/rekeyEvents";
import { uniqueSortedStrings } from "../../utils/array";
import { publishBestEffort } from "../../utils/publishBestEffort";

type DocumentLinkSetEventType = "document.link" | "document.unlink";
type DocumentMutationOrigin = {
  readonly sessionId: string;
  readonly userId: string;
};
type Publish = (event: PublishedRealtimeEvent) => Promise<void>;

interface DocumentEventBase {
  readonly containerPaths?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  readonly documentId: string;
  readonly origin: DocumentMutationOrigin;
}

type PublishInput<T> = T & { readonly publish: Publish };

interface DocumentMutationCreatedInput extends DocumentEventBase {
  readonly eventType: DocumentLinkSetEventType;
  /** The document's KEK target containers after the mutation. */
  readonly linkedContainerIds: readonly string[];
  readonly request: DocumentLinkSetMutationRequest;
}

interface DocumentUpdateCreatedInput extends DocumentEventBase {
  readonly containerIds: readonly string[];
  readonly updateIds: readonly string[];
}

interface DocumentPurgeEventInput extends DocumentEventBase {
  readonly containerIds: readonly string[];
}

function toMutableContainerPaths(
  containerPaths: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, string[]> | undefined {
  if (!containerPaths) return undefined;
  return Object.fromEntries(
    Object.entries(containerPaths).map(([id, path]) => [id, [...path]]),
  );
}

function buildDocumentMutationEvent(
  input: DocumentEventBase & {
    readonly containerIds: readonly string[];
    readonly eventType: DocumentLinkSetEventType | "document.purge";
  },
): PublishedRealtimeEvent {
  const containerPaths = toMutableContainerPaths(input.containerPaths);
  return {
    type: "document_mutation_created",
    containerIds: uniqueSortedStrings(input.containerIds),
    ...(containerPaths === undefined ? {} : { containerPaths }),
    documentId: input.documentId,
    eventType: input.eventType,
    origin: input.origin,
  };
}

export function createDocumentMutationCreatedEvent(
  input: DocumentMutationCreatedInput,
): PublishedRealtimeEvent {
  const mutationTargetContainerId =
    input.request.targetContainerPathRefs.at(-1)?.containerId;
  return buildDocumentMutationEvent({
    ...input,
    containerIds: [
      ...input.linkedContainerIds,
      ...(mutationTargetContainerId ? [mutationTargetContainerId] : []),
    ],
  });
}

export async function publishDocumentMutationCreatedEvent(
  input: PublishInput<DocumentMutationCreatedInput>,
): Promise<void> {
  await publishBestEffort(
    input.publish,
    createDocumentMutationCreatedEvent(input),
    "document mutation event",
  );
}

export function createDocumentUpdateCreatedEvent(
  input: DocumentUpdateCreatedInput,
): PublishedRealtimeEvent {
  const containerPaths = toMutableContainerPaths(input.containerPaths);
  return {
    type: "document_update_created",
    containerIds: [...input.containerIds],
    ...(containerPaths === undefined ? {} : { containerPaths }),
    documentId: input.documentId,
    updateIds: [...input.updateIds],
    origin: input.origin,
  };
}

export async function publishDocumentUpdateCreatedEvent(
  input: PublishInput<DocumentUpdateCreatedInput>,
): Promise<void> {
  await publishBestEffort(
    input.publish,
    createDocumentUpdateCreatedEvent(input),
    "document update event",
  );
}

export async function publishDocumentSyncContainerRekeyEvents(input: {
  readonly containerRekeys: readonly {
    readonly ancestorIds?: readonly string[] | undefined;
    readonly request: ContainerMutationRequest;
    readonly response: ContainerMutationResponse;
  }[];
  readonly origin: DocumentMutationOrigin;
  readonly publish: Publish;
}): Promise<void> {
  await publishAppliedContainerRekeyEvents({
    containerRekeys: input.containerRekeys,
    label: "container mutation notification",
    origin: input.origin,
    publish: input.publish,
  });
}

export function createDocumentPurgeEvent(
  input: DocumentPurgeEventInput,
): PublishedRealtimeEvent {
  return buildDocumentMutationEvent({
    ...input,
    eventType: "document.purge",
  });
}

export async function publishDocumentPurgeEvent(
  input: PublishInput<DocumentPurgeEventInput>,
): Promise<void> {
  await publishBestEffort(
    input.publish,
    createDocumentPurgeEvent(input),
    "document purge event",
  );
}

export async function publishDocumentWriteEvents(input: {
  readonly containerPaths?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  readonly containerRekeys: readonly {
    readonly ancestorIds?: readonly string[] | undefined;
    readonly request: ContainerMutationRequest;
    readonly response: ContainerMutationResponse;
  }[];
  readonly documentId: string;
  readonly insertedUpdateIds: readonly string[];
  readonly linkedContainerIds: readonly string[];
  readonly origin: DocumentMutationOrigin;
  readonly publish: Publish;
}): Promise<void> {
  await publishDocumentSyncContainerRekeyEvents({
    containerRekeys: input.containerRekeys,
    origin: input.origin,
    publish: input.publish,
  });
  // Broadcast only on newly inserted content; idempotent retries skip peers.
  if (input.insertedUpdateIds.length > 0) {
    await publishDocumentUpdateCreatedEvent({
      containerIds: input.linkedContainerIds,
      containerPaths: input.containerPaths,
      documentId: input.documentId,
      origin: input.origin,
      publish: input.publish,
      updateIds: input.insertedUpdateIds,
    });
  }
}
