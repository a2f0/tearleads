import { z } from "zod";
import { loosePlainObject, schemaGuard } from "../../schema";

export const WebSocketTicketResponseSchema = loosePlainObject({
  ticket: z.string(),
});

export type WebSocketTicketResponse = z.infer<
  typeof WebSocketTicketResponseSchema
>;

export const isWebSocketTicketResponse = schemaGuard(
  WebSocketTicketResponseSchema,
);
