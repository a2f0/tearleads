import { z } from "zod";

export const EffectiveAccessLevelSchema = z.literal(["admin", "read", "write"]);
