import { deriveStableDocumentId } from "../../data/documents/shared/stableDocumentId";

const CONTAINER_ID_DOMAIN = "tearleads:purge-replacement:container:v1";
const DOCUMENT_ID_DOMAIN = "tearleads:purge-replacement:document:v1";
const HKDF_SALT_PREFIX = "tearleads.purge-replacement-ids.hkdf-salt.v1";
const CANONICAL_SELF_CONTACT_LOCAL_ID_PREFIX = "self_contact_v1_";
const UTF8_ENCODER = new TextEncoder();

export interface PurgeReplacementIdInput {
  readonly organizationId: string;
  readonly previousId: string;
  readonly secret: Uint8Array;
}

export interface PurgeReplacementIdMaps {
  /** Maps each purged container id to its replacement container id. */
  readonly containerIds: ReadonlyMap<string, string>;
  /**
   * Maps archived canonical self-contact `localId`s (`self_contact_v1_*`) to
   * their derived replacement ids so the canonical local key stays free for
   * the replacement organization's fresh Contacts container.
   */
  readonly documentLocalIdRemaps: ReadonlyMap<string, string>;
  /**
   * Maps each reset `documents` row's `localId` to its fresh replacement
   * `recoveryDocumentId` when the row previously held a server or recovery id
   * (or is an archived canonical self-contact).
   */
  readonly documentRecoveryIds: ReadonlyMap<string, string>;
}

function encodeLengthPrefixed(
  chunks: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += 4 + chunk.byteLength;
  }
  const output = new Uint8Array(new ArrayBuffer(totalLength));
  const view = new DataView(output.buffer);
  let offset = 0;
  for (const chunk of chunks) {
    view.setUint32(offset, chunk.byteLength, false);
    offset += 4;
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function formatUuidV4(bytes: Uint8Array): string {
  const copy = bytes.slice(0, 16);
  const versionByte = copy[6] ?? 0;
  const variantByte = copy[8] ?? 0;
  copy[6] = (versionByte & 0x0f) | 0x40;
  copy[8] = (variantByte & 0x3f) | 0x80;
  const hex = Array.from(copy, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function importHkdfSecret(secret: Uint8Array): Promise<CryptoKey> {
  if (secret.byteLength === 0) {
    throw new Error(
      "Purge replacement ID derivation requires a non-empty secret",
    );
  }
  const material = new Uint8Array(new ArrayBuffer(secret.byteLength));
  material.set(secret);
  return crypto.subtle.importKey("raw", material, "HKDF", false, [
    "deriveBits",
  ]);
}

async function deriveReplacementIdWithKey(
  keyMaterial: CryptoKey,
  domain: string,
  organizationId: string,
  previousId: string,
): Promise<string> {
  const salt = encodeLengthPrefixed([
    UTF8_ENCODER.encode(HKDF_SALT_PREFIX),
    UTF8_ENCODER.encode(organizationId),
  ]);
  const baseInfo = [
    UTF8_ENCODER.encode(domain),
    UTF8_ENCODER.encode(previousId),
  ];
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const info = encodeLengthPrefixed(
      attempt === 0 ? baseInfo : [...baseInfo, Uint8Array.of(attempt)],
    );
    const bits = await crypto.subtle.deriveBits(
      { hash: "SHA-256", info, name: "HKDF", salt },
      keyMaterial,
      128,
    );
    const derived = formatUuidV4(new Uint8Array(bits));
    if (derived !== previousId) {
      return derived;
    }
  }
  throw new Error("Could not derive a fresh purge replacement identifier");
}

/**
 * Deterministically derives a fresh container id for an owner recovering a
 * purged personal organization into `organizationId` using HKDF-SHA256 keyed
 * by the owner's enrolled user-key epoch secret. Every enrolled owner device
 * derives the same id while outsiders and re-invited members cannot predict
 * or collide with it.
 */
export async function derivePurgeReplacementContainerId(
  input: PurgeReplacementIdInput,
): Promise<string> {
  const keyMaterial = await importHkdfSecret(input.secret);
  return deriveReplacementIdWithKey(
    keyMaterial,
    CONTAINER_ID_DOMAIN,
    input.organizationId,
    input.previousId,
  );
}

/**
 * Deterministically derives a fresh remote document id for an owner recovering
 * a purged personal organization into `organizationId` using HKDF-SHA256 keyed
 * by the owner's enrolled user-key epoch secret.
 */
export async function derivePurgeReplacementDocumentId(
  input: PurgeReplacementIdInput,
): Promise<string> {
  const keyMaterial = await importHkdfSecret(input.secret);
  return deriveReplacementIdWithKey(
    keyMaterial,
    DOCUMENT_ID_DOMAIN,
    input.organizationId,
    input.previousId,
  );
}

/**
 * Builds the deterministic replacement-id maps for every container and synced
 * document covered by a billing-purge replacement reset.
 */
export async function buildPurgeReplacementIdMaps(input: {
  readonly containerIds: readonly string[];
  readonly documentRows: readonly {
    readonly appKind: string;
    readonly documentId: string | null;
    readonly localId: string;
    readonly recoveryDocumentId: string | null;
  }[];
  readonly replacement: {
    readonly idDerivationSecret: Uint8Array;
    readonly organizationId: string;
  };
}): Promise<PurgeReplacementIdMaps> {
  const { organizationId, idDerivationSecret } = input.replacement;
  const keyMaterial = await importHkdfSecret(idDerivationSecret);

  const containerIds = new Map<string, string>();
  await Promise.all(
    [...new Set(input.containerIds)].map(async (previousId) => {
      containerIds.set(
        previousId,
        await deriveReplacementIdWithKey(
          keyMaterial,
          CONTAINER_ID_DOMAIN,
          organizationId,
          previousId,
        ),
      );
    }),
  );

  const documentRecoveryIds = new Map<string, string>();
  const documentLocalIdRemaps = new Map<string, string>();
  await Promise.all(
    input.documentRows
      .filter((row) => row.appKind === "documents")
      .map(async (row) => {
        const isCanonicalSelfContact = row.localId.startsWith(
          CANONICAL_SELF_CONTACT_LOCAL_ID_PREFIX,
        );
        const previousId =
          row.documentId ??
          row.recoveryDocumentId ??
          (isCanonicalSelfContact
            ? await deriveStableDocumentId(row.localId)
            : null);
        if (previousId === null) return;
        const derivedId = await deriveReplacementIdWithKey(
          keyMaterial,
          DOCUMENT_ID_DOMAIN,
          organizationId,
          previousId,
        );
        documentRecoveryIds.set(row.localId, derivedId);
        if (isCanonicalSelfContact) {
          documentLocalIdRemaps.set(row.localId, derivedId);
        }
      }),
  );

  return { containerIds, documentLocalIdRemaps, documentRecoveryIds };
}
