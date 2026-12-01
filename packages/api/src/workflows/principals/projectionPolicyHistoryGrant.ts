import { Buffer } from "node:buffer";
import {
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import { MAX_WRITER_PROJECTION_BATCH_ITEMS } from "@tearleads/validators/request";
import { ReferencedPrincipalStateResponseSchema } from "@tearleads/validators/response";
import { z } from "zod";
import { readConfiguredDocumentSyncCursorHmacKey } from "../../utils/serverSecrets";
import { principalHistoryHead } from "./principalHistoryRecords";
import { PrincipalPolicyError } from "./shared";

const GRANT_DOMAIN = "tearleads.projection-policy-history.read-grant.v2";
const LEGACY_V1_GRANT_DOMAIN =
  "tearleads.projection-policy-history.read-grant.v1";
const GRANT_FORMAT_VERSION = 2;
const processKey = randomBytes(32);

const LegacyV1GrantPayloadSchema = z.object({
  version: z.literal(1),
  organizationId: z.string().min(1),
  objectKind: z.literal([
    "container",
    "document",
    "document-purge",
    "organization",
  ]),
  objectId: z.string().min(1),
  userId: z.string(),
  head: ReferencedPrincipalStateResponseSchema,
});

const UUID_HEX_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/u;
const MAX_ID_BYTES = 512;

const OBJECT_KINDS = [
  "container",
  "document",
  "organization",
  "document-purge",
] as const;

export interface ProjectionPolicyHistoryScope {
  readonly additionalObjectIds?: readonly string[] | undefined;
  readonly organizationId: string;
  readonly objectKind: (typeof OBJECT_KINDS)[number];
  readonly objectId: string;
  readonly userId: string;
}

export interface ProjectionPolicyHistoryGrant
  extends ProjectionPolicyHistoryScope {
  readonly head: ReferencedPrincipalHead;
}

function reject(): PrincipalPolicyError {
  return new PrincipalPolicyError(
    "Projection policy history grant is invalid",
    403,
  );
}

function signature(payloadBytes: Buffer, userId: string): Buffer {
  const configured = readConfiguredDocumentSyncCursorHmacKey();
  const key =
    configured === null
      ? Buffer.from(processKey)
      : Buffer.from(
          hkdfSync("sha256", configured, Buffer.alloc(0), GRANT_DOMAIN, 32),
        );
  try {
    return createHmac("sha256", key)
      .update(GRANT_DOMAIN)
      .update("\0")
      .update(userId, "utf8")
      .update("\0")
      .update(payloadBytes)
      .digest();
  } finally {
    key.fill(0);
  }
}

function encodePositiveVarint(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 1) throw reject();
  const bytes: number[] = [];
  let remaining = BigInt(value);
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function decodePositiveVarint(
  buf: Buffer,
  offset: number,
): { readonly nextOffset: number; readonly value: number } {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 8; i += 1) {
    const pos = offset + i;
    const byte = buf[pos];
    if (byte === undefined) throw reject();
    const low = BigInt(byte & 0x7f);
    if (byte < 0x80) {
      if (i > 0 && low === 0n) throw reject();
      result |= low << shift;
      if (result < 1n || result > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw reject();
      }
      return { nextOffset: pos + 1, value: Number(result) };
    }
    result |= low << shift;
    shift += 7n;
  }
  throw reject();
}

function encodeCompactId(id: string): {
  readonly bytes: Buffer;
  readonly isUuid: boolean;
} {
  if (id.length === 0) throw reject();
  if (UUID_HEX_REGEX.test(id)) {
    return {
      bytes: Buffer.from(id.replaceAll("-", ""), "hex"),
      isUuid: true,
    };
  }
  const utf8 = Buffer.from(id, "utf8");
  if (utf8.length === 0 || utf8.length > MAX_ID_BYTES) throw reject();
  const lengthPrefix = Buffer.allocUnsafe(2);
  lengthPrefix.writeUInt16BE(utf8.length, 0);
  return { bytes: Buffer.concat([lengthPrefix, utf8]), isUuid: false };
}

function decodeCompactId(
  buf: Buffer,
  offset: number,
  isUuid: boolean,
): { readonly nextOffset: number; readonly value: string } {
  if (isUuid) {
    if (offset + 16 > buf.length) throw reject();
    const hex = buf.subarray(offset, offset + 16).toString("hex");
    return {
      nextOffset: offset + 16,
      value: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    };
  }
  if (offset + 2 > buf.length) throw reject();
  const byteLength = buf.readUInt16BE(offset);
  const start = offset + 2;
  const end = start + byteLength;
  if (byteLength < 1 || byteLength > MAX_ID_BYTES || end > buf.length) {
    throw reject();
  }
  const value = buf.subarray(start, end).toString("utf8");
  if (UUID_HEX_REGEX.test(value)) throw reject();
  return { nextOffset: end, value };
}

const MAX_ADDITIONAL_OBJECTS = MAX_WRITER_PROJECTION_BATCH_ITEMS - 1;

function encodeAdditionalObjectIds(
  primaryObjectId: string,
  additionalObjectIds: readonly string[] | undefined,
): Buffer {
  if (!additionalObjectIds || additionalObjectIds.length === 0) {
    return Buffer.alloc(0);
  }
  const unique = [...new Set(additionalObjectIds)].filter(
    (id) => id !== primaryObjectId,
  );
  if (unique.length === 0) return Buffer.alloc(0);
  if (unique.length > MAX_ADDITIONAL_OBJECTS) throw reject();
  return Buffer.concat([
    Buffer.from([unique.length]),
    ...unique.map((id) => {
      const encoded = encodeCompactId(id);
      return Buffer.concat([
        Buffer.from([encoded.isUuid ? 1 : 0]),
        encoded.bytes,
      ]);
    }),
  ]);
}

function decodeAdditionalObjectIds(
  buf: Buffer,
  startOffset: number,
  primaryObjectId: string,
): readonly string[] | undefined {
  if (startOffset === buf.length) return undefined;
  const count = buf[startOffset] ?? 0;
  if (count < 1 || count > MAX_ADDITIONAL_OBJECTS) throw reject();
  let offset = startOffset + 1;
  const seen = new Set<string>([primaryObjectId]);
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    if (offset >= buf.length) throw reject();
    const flag = buf[offset];
    if (flag !== 0 && flag !== 1) throw reject();
    const decoded = decodeCompactId(buf, offset + 1, flag === 1);
    if (seen.has(decoded.value)) throw reject();
    seen.add(decoded.value);
    ids.push(decoded.value);
    offset = decoded.nextOffset;
  }
  if (offset !== buf.length) throw reject();
  return ids;
}

function encodeGrantPayload(input: ProjectionPolicyHistoryGrant): Buffer {
  const head = principalHistoryHead(input.head);
  const kindIndex = OBJECT_KINDS.indexOf(input.objectKind);
  if (
    kindIndex < 0 ||
    !SHA256_HEX_REGEX.test(head.stateHash) ||
    !SHA256_HEX_REGEX.test(head.keyFingerprint)
  ) {
    throw reject();
  }
  const orgEncoded = encodeCompactId(input.organizationId);
  const sameObj = input.objectId === input.organizationId;
  const samePrincipal = head.principalId === input.organizationId;
  const objEncoded = sameObj ? null : encodeCompactId(input.objectId);
  const principalEncoded = samePrincipal
    ? null
    : encodeCompactId(head.principalId);
  const flags =
    kindIndex |
    (head.principalType === "group" ? 1 << 2 : 0) |
    (sameObj ? 1 << 3 : 0) |
    (samePrincipal ? 1 << 4 : 0) |
    (orgEncoded.isUuid ? 1 << 5 : 0) |
    (objEncoded?.isUuid ? 1 << 6 : 0) |
    (principalEncoded?.isUuid ? 1 << 7 : 0);
  const tail = encodeAdditionalObjectIds(
    input.objectId,
    input.additionalObjectIds,
  );
  return Buffer.concat([
    Buffer.from([GRANT_FORMAT_VERSION, flags]),
    orgEncoded.bytes,
    ...(objEncoded ? [objEncoded.bytes] : []),
    ...(principalEncoded ? [principalEncoded.bytes] : []),
    encodePositiveVarint(head.version),
    encodePositiveVarint(head.keyEpoch),
    Buffer.from(head.stateHash, "hex"),
    Buffer.from(head.keyFingerprint, "hex"),
    ...(tail.length > 0 ? [tail] : []),
  ]);
}

function parseGrantFlags(flags: number) {
  const objectKind = OBJECT_KINDS[flags & 0b11];
  if (!objectKind) throw reject();
  const sameObj = (flags & (1 << 3)) !== 0;
  const samePrincipal = (flags & (1 << 4)) !== 0;
  const uuidObj = (flags & (1 << 6)) !== 0;
  const uuidPrincipal = (flags & (1 << 7)) !== 0;
  if ((sameObj && uuidObj) || (samePrincipal && uuidPrincipal)) throw reject();
  return {
    objectKind,
    principalType:
      (flags & (1 << 2)) !== 0 ? ("group" as const) : ("organization" as const),
    sameObj,
    samePrincipal,
    uuidObj,
    uuidOrg: (flags & (1 << 5)) !== 0,
    uuidPrincipal,
  };
}

function decodeGrantPayload(
  buf: Buffer,
  userId: string,
): ProjectionPolicyHistoryGrant {
  if (buf.length < 70 || buf[0] !== GRANT_FORMAT_VERSION) throw reject();
  const parsed = parseGrantFlags(buf[1] ?? 0);

  let offset = 2;
  const org = decodeCompactId(buf, offset, parsed.uuidOrg);
  offset = org.nextOffset;
  const obj = parsed.sameObj
    ? { nextOffset: offset, value: org.value }
    : decodeCompactId(buf, offset, parsed.uuidObj);
  offset = obj.nextOffset;
  const principal = parsed.samePrincipal
    ? { nextOffset: offset, value: org.value }
    : decodeCompactId(buf, offset, parsed.uuidPrincipal);
  offset = principal.nextOffset;
  if (!parsed.sameObj && obj.value === org.value) throw reject();
  if (!parsed.samePrincipal && principal.value === org.value) throw reject();

  const version = decodePositiveVarint(buf, offset);
  offset = version.nextOffset;
  const keyEpoch = decodePositiveVarint(buf, offset);
  offset = keyEpoch.nextOffset;
  if (offset + 64 > buf.length) throw reject();
  const additionalObjectIds = decodeAdditionalObjectIds(
    buf,
    offset + 64,
    obj.value,
  );

  return {
    ...(additionalObjectIds ? { additionalObjectIds } : {}),
    organizationId: org.value,
    objectKind: parsed.objectKind,
    objectId: obj.value,
    userId,
    head: {
      principalType: parsed.principalType,
      principalId: principal.value,
      version: version.value,
      keyEpoch: keyEpoch.value,
      stateHash: buf.subarray(offset, offset + 32).toString("hex"),
      keyFingerprint: buf.subarray(offset + 32, offset + 64).toString("hex"),
    },
  };
}

function legacyV1Signature(payload: string): Buffer {
  const configured = readConfiguredDocumentSyncCursorHmacKey();
  const key =
    configured === null
      ? Buffer.from(processKey)
      : Buffer.from(
          hkdfSync(
            "sha256",
            configured,
            Buffer.alloc(0),
            LEGACY_V1_GRANT_DOMAIN,
            32,
          ),
        );
  try {
    return createHmac("sha256", key)
      .update(LEGACY_V1_GRANT_DOMAIN)
      .update("\0")
      .update(payload)
      .digest();
  } finally {
    key.fill(0);
  }
}

function readLegacyV1Grant(
  payload: string,
  payloadBytes: Buffer,
  supplied: Buffer,
  userId: string,
): ProjectionPolicyHistoryGrant {
  const expected = legacyV1Signature(payload);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
    throw reject();
  }
  let value: unknown;
  try {
    value = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    throw reject();
  }
  const parsed = LegacyV1GrantPayloadSchema.safeParse(value);
  if (!parsed.success || parsed.data.userId !== userId) throw reject();
  return {
    organizationId: parsed.data.organizationId,
    objectKind: parsed.data.objectKind,
    objectId: parsed.data.objectId,
    userId,
    head: parsed.data.head,
  };
}

/** Issue only after authorizing the object and checking its signed policy bindings. */
export function issueProjectionPolicyHistoryGrant(
  input: ProjectionPolicyHistoryGrant,
): string {
  const payloadBytes = encodeGrantPayload(input);
  const encodedPayload = payloadBytes.toString("base64url");
  const encodedSignature = signature(payloadBytes, input.userId).toString(
    "base64url",
  );
  return `${encodedPayload}.${encodedSignature}`;
}

/** This is a read scope, never a verification checkpoint. Recheck live object access on every page. */
export function readProjectionPolicyHistoryGrant(
  token: string,
  userId: string,
): ProjectionPolicyHistoryGrant {
  if (
    userId.length === 0 ||
    token.length > 4096 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u.test(token)
  ) {
    throw reject();
  }
  const [payload, encodedSignature] = token.split(".");
  if (!payload || !encodedSignature) throw reject();
  const payloadBytes = Buffer.from(payload, "base64url");
  if (payloadBytes.toString("base64url") !== payload) throw reject();
  const supplied = Buffer.from(encodedSignature, "base64url");
  // Rolling-deploy bridge (#3499): accept v1 JSON tokens (0x7b === '{') held by
  // clients paging history across the v2 deploy; remove after one release past
  // v2 rollout once all active API instances issue v2 grants and in-flight v1
  // projections have aged out.
  if (payloadBytes[0] === 0x7b) {
    return readLegacyV1Grant(payload, payloadBytes, supplied, userId);
  }
  const expected = signature(payloadBytes, userId);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
    throw reject();
  }
  return decodeGrantPayload(payloadBytes, userId);
}
