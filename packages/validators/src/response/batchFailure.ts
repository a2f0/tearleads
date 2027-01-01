import { z } from "zod";

/**
 * Why one item of a batch failed with an access or consistency error. The
 * other items still succeed.
 */
export function batchFailureSchema<Code extends z.ZodType>(code: Code) {
  return z.strictObject({
    code: code.optional(),
    error: z.string().min(1),
    status: z.literal([403, 404, 409]),
  });
}
