const CONTAINER_ID_DOMAIN = "tearleads:purge-replacement:container:v1";
const DOCUMENT_ID_DOMAIN = "tearleads:purge-replacement:document:v1";
const EMPTY_BYTES = new Uint8Array(0);
const UTF8_ENCODER = new TextEncoder();

export interface PurgeReplacementIdInput {
  readonly organizationId: string;
  readonly previousId: string;
  readonly secret?: Uint8Array | undefined;
}

export interface PurgeReplacementIdMaps {
  /** Maps each purged container id to its replacement container id. */
  readonly containerIds: ReadonlyMap<string, string>;
  /**
   * Maps each reset `documents` row's `localId` to its fresh replacement
   * `recoveryDocumentId` when the row previously held a server or recovery id.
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

function formatUuidV4(digest: Uint8Array): string {
  const bytes = digest.slice(0, 16);
  const versionByte = bytes[6] ?? 0;
  const variantByte = bytes[8] ?? 0;
  bytes[6] = (versionByte & 0x0f) | 0x40;
  bytes[8] = (variantByte & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function deriveReplacementId(
  domain: string,
  input: PurgeReplacementIdInput,
): Promise<string> {
  const baseChunks = [
    UTF8_ENCODER.encode(domain),
    input.secret ?? EMPTY_BYTES,
    UTF8_ENCODER.encode(input.organizationId),
    UTF8_ENCODER.encode(input.previousId),
  ];
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const payload = encodeLengthPrefixed(
      attempt === 0 ? baseChunks : [...baseChunks, Uint8Array.of(attempt)],
    );
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", payload),
    );
    const derived = formatUuidV4(digest);
    if (derived !== input.previousId) {
      return derived;
    }
  }
  throw new Error("Could not derive a fresh purge replacement identifier");
}

/**
 * Deterministically derives a fresh container id for an owner recovering a
 * purged personal organization into `organizationId`. Including the owner's
 * shared user-key epoch secret keeps every enrolled owner device aligned on
 * the same id while preventing outsiders or re-invited members from colliding
 * with their archived pre-purge local rows.
 */
export function derivePurgeReplacementContainerId(
  input: PurgeReplacementIdInput,
): Promise<string> {
  return deriveReplacementId(CONTAINER_ID_DOMAIN, input);
}

/**
 * Deterministically derives a fresh remote document id for an owner recovering
 * a purged personal organization into `organizationId`.
 */
export function derivePurgeReplacementDocumentId(
  input: PurgeReplacementIdInput,
): Promise<string> {
  return deriveReplacementId(DOCUMENT_ID_DOMAIN, input);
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
    readonly idDerivationSecret?: Uint8Array | undefined;
    readonly organizationId: string;
  };
}): Promise<PurgeReplacementIdMaps> {
  const { organizationId, idDerivationSecret: secret } = input.replacement;
  const containerIds = new Map<string, string>();
  await Promise.all(
    [...new Set(input.containerIds)].map(async (previousId) => {
      containerIds.set(
        previousId,
        await derivePurgeReplacementContainerId({
          organizationId,
          previousId,
          secret,
        }),
      );
    }),
  );

  const documentRecoveryIds = new Map<string, string>();
  await Promise.all(
    input.documentRows
      .filter((row) => row.appKind === "documents")
      .map(async (row) => {
        const previousId = row.documentId ?? row.recoveryDocumentId;
        if (previousId === null) return;
        documentRecoveryIds.set(
          row.localId,
          await derivePurgeReplacementDocumentId({
            organizationId,
            previousId,
            secret,
          }),
        );
      }),
  );

  return { containerIds, documentRecoveryIds };
}
