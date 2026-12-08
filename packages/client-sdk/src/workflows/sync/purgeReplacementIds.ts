import { PurgeReplacementDomain } from "@tearleads/core";
import {
  deriveStableDocumentId,
  SELF_CONTACT_DOCUMENT_ID_PREFIX,
} from "../../data/documents/shared/stableDocumentId";
import { getRustSyncClient } from "../../data/shared/rustClient";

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

interface PurgeDocumentInput {
  readonly appKind: string;
  readonly documentId: string | null;
  readonly localId: string;
  readonly recoveryDocumentId: string | null;
}

interface PreparedDocumentItem {
  readonly isCanonicalSelfContact: boolean;
  readonly localId: string;
  readonly previousId: string;
}

async function prepareDocumentItems(
  rows: readonly PurgeDocumentInput[],
): Promise<PreparedDocumentItem[]> {
  const results = await Promise.all(
    rows
      .filter((row) => row.appKind === "documents")
      .map(async (row): Promise<PreparedDocumentItem | null> => {
        const isCanonicalSelfContact = row.localId.startsWith(
          SELF_CONTACT_DOCUMENT_ID_PREFIX,
        );
        const previousId =
          row.documentId ??
          row.recoveryDocumentId ??
          (isCanonicalSelfContact
            ? await deriveStableDocumentId(row.localId)
            : null);
        return previousId === null
          ? null
          : { isCanonicalSelfContact, localId: row.localId, previousId };
      }),
  );
  return results.filter((item): item is PreparedDocumentItem => item !== null);
}

/**
 * Deterministically derives a fresh container id for an owner recovering a
 * purged personal organization into `organizationId` using HKDF-SHA256 in
 * `tearleads-client`.
 */
export async function derivePurgeReplacementContainerId(
  input: PurgeReplacementIdInput,
): Promise<string> {
  return getRustSyncClient().derivePurgeReplacementId({
    domain: PurgeReplacementDomain.CONTAINER,
    organizationId: input.organizationId,
    previousId: input.previousId,
    secret: input.secret,
  }).replacementId;
}

/**
 * Deterministically derives a fresh remote document id for an owner recovering
 * a purged personal organization into `organizationId` using HKDF-SHA256 in
 * `tearleads-client`.
 */
export async function derivePurgeReplacementDocumentId(
  input: PurgeReplacementIdInput,
): Promise<string> {
  return getRustSyncClient().derivePurgeReplacementId({
    domain: PurgeReplacementDomain.DOCUMENT,
    organizationId: input.organizationId,
    previousId: input.previousId,
    secret: input.secret,
  }).replacementId;
}

/**
 * Builds the deterministic replacement-id maps for every container and synced
 * document covered by a billing-purge replacement reset in one Rust HKDF batch.
 */
export async function buildPurgeReplacementIdMaps(input: {
  readonly containerIds: readonly string[];
  readonly documentRows: readonly PurgeDocumentInput[];
  readonly replacement: {
    readonly idDerivationSecret: Uint8Array;
    readonly organizationId: string;
  };
}): Promise<PurgeReplacementIdMaps> {
  const { organizationId, idDerivationSecret } = input.replacement;
  const uniqueContainers = [...new Set(input.containerIds)];
  const docInputs = await prepareDocumentItems(input.documentRows);

  const batchItems = [
    ...uniqueContainers.map((previousId) => ({
      domain: PurgeReplacementDomain.CONTAINER,
      previousId,
    })),
    ...docInputs.map(({ previousId }) => ({
      domain: PurgeReplacementDomain.DOCUMENT,
      previousId,
    })),
  ];

  const { replacementIds } = getRustSyncClient().derivePurgeReplacementIdsBatch(
    {
      items: batchItems,
      organizationId,
      secret: idDerivationSecret,
    },
  );
  if (replacementIds.length !== batchItems.length) {
    throw new Error(
      `@tearleads/core returned ${replacementIds.length} purge replacement ids for ${batchItems.length} inputs`,
    );
  }

  const containerIds = new Map<string, string>();
  uniqueContainers.forEach((previousId, index) => {
    const derivedId = replacementIds[index];
    if (derivedId !== undefined) containerIds.set(previousId, derivedId);
  });

  const documentRecoveryIds = new Map<string, string>();
  const documentLocalIdRemaps = new Map<string, string>();
  docInputs.forEach((doc, index) => {
    const derivedId = replacementIds[uniqueContainers.length + index];
    if (derivedId === undefined) return;
    documentRecoveryIds.set(doc.localId, derivedId);
    if (doc.isCanonicalSelfContact) {
      documentLocalIdRemaps.set(doc.localId, derivedId);
    }
  });

  return { containerIds, documentLocalIdRemaps, documentRecoveryIds };
}
