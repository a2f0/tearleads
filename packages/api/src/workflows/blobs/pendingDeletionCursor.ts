import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import { BlobBytesPathParamsSchema } from "@tearleads/validators/operation";

const MEMBER_PENDING_DELETION_CURSOR_DOMAIN =
  "tearleads.member-pending-blob-deletions-cursor.v1";
const MEMBER_CURSOR_PREFIX = "m1/";
const MEMBER_CURSOR_IV_BYTES = 12;
const MEMBER_CURSOR_AUTH_TAG_BYTES = 16;
const UUID_UTF8_BYTES = 36;
const MEMBER_CURSOR_TOKEN_BYTES =
  MEMBER_CURSOR_IV_BYTES + MEMBER_CURSOR_AUTH_TAG_BYTES + UUID_UTF8_BYTES;
// 64 raw bytes encode to 86 unpadded base64url characters.
const MEMBER_CURSOR_PATTERN = /^m1\/[A-Za-z0-9_-]{86}$/u;

export class PendingBlobDeletionsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 400,
  ) {
    super(message);
    this.name = "PendingBlobDeletionsError";
  }
}

function deriveCursorKey(cursorHmacKey: string): Buffer {
  return createHmac("sha256", cursorHmacKey)
    .update(MEMBER_PENDING_DELETION_CURSOR_DOMAIN, "utf8")
    .digest();
}

function cursorAad(organizationId: string, userId: string): Buffer {
  return Buffer.from(
    JSON.stringify([
      MEMBER_PENDING_DELETION_CURSOR_DOMAIN,
      organizationId,
      userId,
    ]),
    "utf8",
  );
}

/**
 * Encrypts and authenticates a member pending-deletion continuation position
 * (`afterId`) bound to the caller and organization. Plaintext blob IDs and
 * internal scan offsets are never exposed on the wire.
 */
export function sealMemberPendingDeletionCursor(input: {
  readonly afterId: string;
  readonly cursorHmacKey: string;
  readonly organizationId: string;
  readonly userId: string;
}): string {
  const parsed = BlobBytesPathParamsSchema.shape.blobId.safeParse(
    input.afterId,
  );
  if (
    !parsed.success ||
    Buffer.byteLength(parsed.data, "utf8") !== UUID_UTF8_BYTES
  ) {
    throw new Error("Invalid blobId for member pending-deletion cursor");
  }
  const key = deriveCursorKey(input.cursorHmacKey);
  const iv = randomBytes(MEMBER_CURSOR_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(cursorAad(input.organizationId, input.userId));
  const encrypted = Buffer.concat([
    cipher.update(parsed.data, "utf8"),
    cipher.final(),
  ]);
  const token = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
    "base64url",
  );
  return `${MEMBER_CURSOR_PREFIX}${token}`;
}

/**
 * Opens and verifies a member pending-deletion continuation cursor for the
 * exact caller and organization. Any forged, replayed, cross-user, cross-org,
 * or malformed cursor fails closed with a 400 error.
 */
export function openMemberPendingDeletionCursor(input: {
  readonly cursor: string;
  readonly cursorHmacKey: string;
  readonly organizationId: string;
  readonly userId: string;
}): string {
  try {
    if (!MEMBER_CURSOR_PATTERN.test(input.cursor)) {
      throw new Error("Malformed cursor");
    }
    const encoded = input.cursor.slice(MEMBER_CURSOR_PREFIX.length);
    const bytes = Buffer.from(encoded, "base64url");
    if (
      bytes.byteLength !== MEMBER_CURSOR_TOKEN_BYTES ||
      bytes.toString("base64url") !== encoded
    ) {
      throw new Error("Non-canonical cursor");
    }
    const iv = bytes.subarray(0, MEMBER_CURSOR_IV_BYTES);
    const authTag = bytes.subarray(
      MEMBER_CURSOR_IV_BYTES,
      MEMBER_CURSOR_IV_BYTES + MEMBER_CURSOR_AUTH_TAG_BYTES,
    );
    const ciphertext = bytes.subarray(
      MEMBER_CURSOR_IV_BYTES + MEMBER_CURSOR_AUTH_TAG_BYTES,
    );
    const decipher = createDecipheriv(
      "aes-256-gcm",
      deriveCursorKey(input.cursorHmacKey),
      iv,
    );
    decipher.setAAD(cursorAad(input.organizationId, input.userId));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    const parsed = BlobBytesPathParamsSchema.shape.blobId.safeParse(plaintext);
    if (!parsed.success) {
      throw new Error("Invalid cursor payload");
    }
    return parsed.data;
  } catch {
    throw new PendingBlobDeletionsError("Invalid cursor", 400);
  }
}
