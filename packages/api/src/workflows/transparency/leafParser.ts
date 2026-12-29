import {
  type KeyingVerificationCode,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { z } from "zod";
import {
  buildCanonicalLeafPayloadObject,
  type CanonicalTransparencyLeaf,
  deriveTransparencyLeafObjectKey,
  TRANSPARENCY_LEAF_VERSION,
  type TransparencyLeafParseResult,
} from "./leafTypes";
import { validateCanonicalLeaf } from "./leafValidate";

const commonLeafFields = {
  objectKey: z.string(),
  version: z.literal(TRANSPARENCY_LEAF_VERSION),
};

const manifestObjectKindSchema = z.union([
  z.literal("container"),
  z.literal("document"),
]);

const parsedLeafSchema = z.discriminatedUnion("leafKind", [
  z.strictObject({
    ...commonLeafFields,
    identityBundleFingerprint: z.string(),
    leafKind: z.literal("root_identity_pop"),
    prevHash: z.null(),
    rootRecoveryKeyFingerprint: z.string(),
    rootSigningKeyFingerprint: z.string(),
    statementHash: z.string(),
    userId: z.string(),
  }),
  z.strictObject({
    ...commonLeafFields,
    deviceStateVersion: z.number(),
    keyEpoch: z.number(),
    leafKind: z.literal("user_device_state_head"),
    prevHash: z.string().nullable(),
    stateHash: z.string(),
    userEncryptionKeyFingerprint: z.string(),
    userId: z.string(),
  }),
  z.strictObject({
    ...commonLeafFields,
    keyEpoch: z.number(),
    keyFingerprint: z.string(),
    leafKind: z.literal("principal_policy_head"),
    organizationId: z.string(),
    policyVersion: z.number(),
    prevHash: z.string().nullable(),
    principalId: z.string(),
    principalType: z.union([z.literal("organization"), z.literal("group")]),
    stateHash: z.string(),
  }),
  z.strictObject({
    ...commonLeafFields,
    epoch: z.number(),
    leafKind: z.literal("access_manifest_head"),
    manifestHash: z.string(),
    objectId: z.string(),
    objectKind: manifestObjectKindSchema,
    organizationId: z.string(),
    prevHash: z.string().nullable(),
  }),
  z.strictObject({
    ...commonLeafFields,
    bundleHash: z.string(),
    contentKeyCommitment: z.string(),
    contentKeyEpoch: z.number(),
    documentId: z.string(),
    leafKind: z.literal("document_content_key_bundle"),
    linkSetManifestHash: z.string(),
    organizationId: z.string(),
    prevHash: z.string().nullable(),
  }),
  z.strictObject({
    ...commonLeafFields,
    bindingId: z.string(),
    blobId: z.string(),
    documentId: z.string(),
    documentManifestHash: z.string(),
    eventHash: z.string(),
    eventType: z.union([
      z.literal("attachment.bind"),
      z.literal("attachment.detach"),
    ]),
    leafKind: z.literal("attachment_binding_event"),
    organizationId: z.string(),
    prevHash: z.string().nullable(),
    previousBindingId: z.string().nullable(),
    slotIdHash: z.string(),
  }),
  z.strictObject({
    ...commonLeafFields,
    eventHash: z.string(),
    leafKind: z.literal("purge_proof"),
    objectId: z.string(),
    objectKind: manifestObjectKindSchema,
    organizationId: z.string(),
    prevHash: z.string(),
    sourceContainerId: z.string().nullable(),
  }),
  z.strictObject({
    ...commonLeafFields,
    committedVersionVectorHash: z.string(),
    documentId: z.string(),
    leafKind: z.literal("document_content_head"),
    organizationId: z.string(),
    prevHash: z.string().nullable(),
    sequence: z.number(),
    writeHeaderHash: z.string(),
  }),
]);

function fail(
  code: KeyingVerificationCode,
  reason: string,
): TransparencyLeafParseResult {
  return { code, ok: false, reason };
}

function stripWireEnvelope(parsed: z.infer<typeof parsedLeafSchema>): {
  readonly leaf: CanonicalTransparencyLeaf;
  readonly objectKey: string;
} {
  const { objectKey, version: _version, ...rest } = parsed;
  if (rest.leafKind === "root_identity_pop") {
    const { prevHash: _prevHash, ...pop } = rest;
    return { leaf: pop, objectKey };
  }
  return { leaf: rest, objectKey };
}

/**
 * Strictly parses a canonical `v1` transparency leaf payload JSON string,
 * rejecting non-canonical key/number serialization, unexpected keys,
 * mismatched `objectKey`, or per-kind invariant violations.
 */
export function parseCanonicalTransparencyLeaf(
  canonicalLeafJson: string,
): TransparencyLeafParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(canonicalLeafJson);
  } catch {
    return fail("invalid_shape", "transparency leaf JSON could not be parsed");
  }
  if (!isPlainObject(raw)) {
    return fail("invalid_shape", "transparency leaf must be a JSON object");
  }
  const checked = parsedLeafSchema.safeParse(raw);
  if (!checked.success) {
    return fail("invalid_shape", "transparency leaf shape or keys are invalid");
  }
  const { leaf, objectKey } = stripWireEnvelope(checked.data);
  const validationErr = validateCanonicalLeaf(leaf);
  if (validationErr) {
    return validationErr;
  }
  if (objectKey !== deriveTransparencyLeafObjectKey(leaf)) {
    return fail(
      "object_mismatch",
      "transparency leaf.objectKey does not match canonical object key",
    );
  }
  let canonicalText: string;
  try {
    canonicalText = serializeKeyingCanonicalJson(
      buildCanonicalLeafPayloadObject(leaf),
    );
  } catch {
    return fail(
      "invalid_shape",
      "transparency leaf is not valid canonical JSON",
    );
  }
  if (canonicalText !== canonicalLeafJson) {
    return fail(
      "invalid_shape",
      "transparency leaf JSON is not in canonical key/number form",
    );
  }
  return { ok: true, value: leaf };
}
