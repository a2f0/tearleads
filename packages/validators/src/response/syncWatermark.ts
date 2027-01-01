import { z } from "zod";
import { loosePlainObject, schemaGuard } from "../schema";

export const SyncWatermarkSchema = loosePlainObject({
  id: z.string(),
  updatedAt: z.string(),
});

export type SyncWatermark = z.infer<typeof SyncWatermarkSchema>;

export const isSyncWatermark = schemaGuard(SyncWatermarkSchema);
