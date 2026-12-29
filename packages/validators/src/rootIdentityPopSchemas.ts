import { z } from "zod";
import { registerJsonSchemaFragment } from "./jsonSchema";
import {
  boundedNonEmptyStringSchema,
  fixedLengthBase64BytesSchema,
  loosePlainObject,
  sha256HexStringSchema,
  uuidStringSchema,
} from "./schema";
import {
  CANONICAL_SIGNED_AT_PATTERN,
  isCanonicalSignedAt,
  ML_DSA87_SIGNATURE_BYTES,
  SIGNED_AT_CONTRACT,
} from "./util";

const MAX_ROOT_IDENTITY_POP_TRUST_DOMAIN_LENGTH = 512;

/**
 * Root-signed proof-of-possession statement (`root_identity_pop`) binding a
 * user's root ML-DSA-87 signing key, root ML-KEM-1024 recovery key, and
 * identity-link v1 bundle fingerprint under the deployment identity trust
 * domain. Shared by `POST /auth/register` and `GET /auth/user-identity/:userId`.
 */
export const RootIdentityPopSchema = loosePlainObject({
  identityBundleFingerprint: sha256HexStringSchema,
  identityTrustDomain: boundedNonEmptyStringSchema(
    MAX_ROOT_IDENTITY_POP_TRUST_DOMAIN_LENGTH,
  ),
  rootRecoveryKeyFingerprint: sha256HexStringSchema,
  rootSigningKeyFingerprint: sha256HexStringSchema,
  signature: fixedLengthBase64BytesSchema(ML_DSA87_SIGNATURE_BYTES),
  signedAt: registerJsonSchemaFragment(
    z.string().refine(isCanonicalSignedAt, {
      message: `signedAt must be ${SIGNED_AT_CONTRACT}`,
    }),
    { pattern: CANONICAL_SIGNED_AT_PATTERN.source, type: "string" },
  ),
  suite: z.literal("ml-dsa87-root-identity-pop-v1"),
  userId: uuidStringSchema,
  version: z.literal(1),
});
