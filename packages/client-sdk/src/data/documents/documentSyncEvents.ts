import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  WsDocumentUpdateCreatedHintSchema,
  type WsInvalidationHint,
} from "@tearleads/validators/realtime";

type DocumentUpdateCreatedEvent = Extract<
  WsInvalidationHint,
  { type: "document_update_created" }
>;

interface DocumentMutationCreatedEvent {
  type: "document_mutation_created";
  containerIds: string[];
  documentId: string;
  eventType: "document.link" | "document.purge" | "document.unlink";
}

export function isDocumentUpdateCreatedEvent(
  event: unknown,
): event is DocumentUpdateCreatedEvent {
  return WsDocumentUpdateCreatedHintSchema.safeParse(event).success;
}

export function isDocumentMutationCreatedEvent(
  event: unknown,
): event is DocumentMutationCreatedEvent {
  if (!isPlainObject(event)) {
    return false;
  }

  const containerIds = Reflect.get(event, "containerIds");
  const documentId = Reflect.get(event, "documentId");
  const eventType = Reflect.get(event, "eventType");

  return (
    Reflect.get(event, "type") === "document_mutation_created" &&
    typeof documentId === "string" &&
    documentId.length > 0 &&
    (eventType === "document.link" ||
      eventType === "document.purge" ||
      eventType === "document.unlink") &&
    Array.isArray(containerIds) &&
    containerIds.length > 0 &&
    containerIds.every(
      (containerId) =>
        typeof containerId === "string" && containerId.length > 0,
    )
  );
}
