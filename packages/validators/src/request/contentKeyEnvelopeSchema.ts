import { z } from "zod";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaView,
} from "../jsonSchema";
import { fixedLengthBase64BytesSchema, plainObjectSchema } from "../schema";

// AES-GCM wraps a 32-byte key with a 16-byte authentication tag (48 bytes = 64 canonical base64 chars, no padding).
const WRAPPED_KEY_PATTERN = "^[A-Za-z0-9+/]{64}$";
const WRAPPED_KEY_EXPRESSION = new RegExp(WRAPPED_KEY_PATTERN, "u");
export const ContentKeyWrappedKeySchema = registerJsonSchemaFragment(
  z.custom<string>(
    (value) =>
      typeof value === "string" &&
      value.length === 64 &&
      WRAPPED_KEY_EXPRESSION.test(value),
  ),
  {
    type: "string",
    minLength: 64,
    maxLength: 64,
    pattern: WRAPPED_KEY_PATTERN,
  },
);

// ML-KEM-1024 ciphertext (1,568 bytes = 2,092 canonical base64 chars).
const ContentKeyKemCipherTextSchema = fixedLengthBase64BytesSchema(1568);

export function contentKeyWrappingMetadataSchema(kind: "document" | "blob") {
  const shape = z.strictObject({
    suite: z.literal(
      `tearleads.${kind}.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek`,
    ),
    kemCipherText: ContentKeyKemCipherTextSchema,
  });
  // Keep metadata opaque to envelope consumers, which verify both submitted
  // and stored envelopes. Runtime validation and OpenAPI use the same shape.
  return registerJsonSchemaView(
    plainObjectSchema.refine((value) => shape.safeParse(value).success),
    shape,
  );
}
