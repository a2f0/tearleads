import { z } from "zod";
import { schemaGuard } from "../schema";

export const EffectiveAccessLevelSchema = z.literal(["admin", "read", "write"]);

export type EffectiveAccessLevel = z.infer<typeof EffectiveAccessLevelSchema>;

export const isEffectiveAccessLevel = schemaGuard(EffectiveAccessLevelSchema);
