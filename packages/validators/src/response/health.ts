import { z } from "zod";
import { loosePlainObject, schemaGuard } from "../schema";

export const HealthResponseSchema = loosePlainObject({
  message: z.string(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const isHealthResponse = schemaGuard(HealthResponseSchema);
