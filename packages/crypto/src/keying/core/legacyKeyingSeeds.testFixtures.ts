import { computeKeyingDomainHash } from "./canonical";
import {
  assertExactKeys,
  normalizeContentObjectKind,
  normalizeContentRecordEncryptionSuite,
  readContentRecordId,
  readPositiveInteger,
  readString,
  readVersion,
} from "./shared";

/*
 * The TypeScript `@tearleads/core` replaced when the first keying hashes
 * moved there, as it stood at 98a7dfc60. Every hash made before the move
 * covers what this produced, so the core is held to it.
 */

const NONCE_DOMAIN = "content record nonce domain";

export function legacyContentRecordNonceDomainHash(
  value: unknown,
): Promise<string> {
  const record = assertExactKeys(
    value,
    [
      "contentKeyEpoch",
      "contentRecordId",
      "encryptionSuite",
      "objectId",
      "objectKind",
      "organizationId",
      "version",
    ],
    NONCE_DOMAIN,
  );
  return computeKeyingDomainHash(
    "tearleads.keying.content-record-nonce-domain",
    {
      version: readVersion(record, NONCE_DOMAIN),
      organizationId: readString(record, "organizationId", NONCE_DOMAIN),
      objectKind: normalizeContentObjectKind(record.objectKind, NONCE_DOMAIN),
      objectId: readString(record, "objectId", NONCE_DOMAIN),
      contentKeyEpoch: readPositiveInteger(
        record,
        "contentKeyEpoch",
        NONCE_DOMAIN,
      ),
      encryptionSuite: normalizeContentRecordEncryptionSuite(
        record.encryptionSuite,
        NONCE_DOMAIN,
      ),
      contentRecordId: readContentRecordId(
        record,
        "contentRecordId",
        NONCE_DOMAIN,
      ),
    },
  );
}
