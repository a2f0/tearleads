import { z } from "zod";
import { loosePlainObject, schemaGuard } from "../schema";

export const ErrorResponseSchema = loosePlainObject({
  error: z.string(),
});

export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export const isErrorResponse = schemaGuard(ErrorResponseSchema);
