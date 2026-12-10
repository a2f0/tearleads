import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentWriteHeaders,
  documentContentKeyEpochs,
  documentContentWriteHeaders,
} from "@tearleads/api-shared/schema";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { uuidValue } from "../../../utils/postgresSql";

function dependencyValues(header: SQL): SQL {
  return sql`jsonb_array_elements_text(${header}->'dependencyManifestHashes') as dependency(value)`;
}

const dependencyHashRowSchema = z.object({
  document_id: z.string(),
  hash: z.unknown(),
});

/**
 * Each document's unique signed path hashes, sorted, in one statement for all
 * of them: the union is over `(document, hash)` pairs, so a document's set is
 * the one its own read returns. A document with a hash that is not a string
 * is left out of `hashesByDocumentId` and named in `unreadableDocumentIds`.
 */
async function readDocumentContentWriteDependencyHashes(
  documentIds: readonly string[],
  executor: DatabaseSession,
  options?: { readonly includeContentKeyBundles?: boolean | undefined },
): Promise<{
  readonly hashesByDocumentId: Map<string, string[]>;
  readonly unreadableDocumentIds: Set<string>;
}> {
  const hashesByDocumentId = new Map<string, string[]>();
  const unreadableDocumentIds = new Set<string>();
  const uniqueIds = [...new Set(documentIds)];
  if (uniqueIds.length === 0) {
    return { hashesByDocumentId, unreadableDocumentIds };
  }
  const documentUuids = sql`(${sql.join(uniqueIds.map(uuidValue), sql`, `)})`;
  const contentKeyUnions = options?.includeContentKeyBundles
    ? sql`
      union
      select ${documentContentKeyEpochs.documentId} as document_id, dependency.value as hash
      from ${documentContentKeyEpochs}
      cross join jsonb_array_elements_text(${documentContentKeyEpochs.signedBundle}->'openingContainerManifestHashes') as dependency(value)
      where ${documentContentKeyEpochs.documentId} in ${documentUuids}
      union
      select ${documentContentKeyEpochs.documentId} as document_id, dependency.value as hash
      from ${documentContentKeyEpochs}
      cross join jsonb_array_elements_text(${documentContentKeyEpochs.signedBundle}->'authorizingManifestHashes') as dependency(value)
      where ${documentContentKeyEpochs.documentId} in ${documentUuids}
    `
    : sql``;
  const result = await executor.execute(sql`
    select ${documentContentWriteHeaders.documentId} as document_id, dependency.value as hash
    from ${documentContentWriteHeaders}
    cross join ${dependencyValues(sql`${documentContentWriteHeaders.header}`)}
    where ${documentContentWriteHeaders.documentId} in ${documentUuids}
    union
    select ${attachmentBindings.documentId} as document_id, dependency.value as hash
    from ${blobContentWriteHeaders}
    inner join ${attachmentBindings}
      on ${attachmentBindings.blobId} = ${blobContentWriteHeaders.blobId}
    cross join ${dependencyValues(sql`${blobContentWriteHeaders.header}`)}
    where ${attachmentBindings.documentId} in ${documentUuids}
    ${contentKeyUnions}
  `);
  for (const row of result.rows) {
    const parsed = dependencyHashRowSchema.safeParse(row);
    if (!parsed.success)
      throw new Error("Invalid stored write dependency hash");
    const { document_id: documentId, hash } = parsed.data;
    if (typeof hash !== "string") {
      unreadableDocumentIds.add(documentId);
      continue;
    }
    const hashes = hashesByDocumentId.get(documentId);
    if (hashes) hashes.push(hash);
    else hashesByDocumentId.set(documentId, [hash]);
  }
  for (const documentId of unreadableDocumentIds)
    hashesByDocumentId.delete(documentId);
  for (const hashes of hashesByDocumentId.values()) hashes.sort();
  return { hashesByDocumentId, unreadableDocumentIds };
}

/**
 * The spelling a `uuid` column returns. A request may spell a document id in
 * upper case; the statement matches it either way, and its rows come back
 * lower case, so a lookup by the caller's spelling would miss them.
 */
function storedDocumentId(documentId: string): string {
  return documentId.toLowerCase();
}

/** Transfer unique signed path hashes, not every retained ciphertext header. */
export async function listDocumentContentWriteDependencyHashes(
  documentId: string,
  executor: DatabaseSession,
  options?: { readonly includeContentKeyBundles?: boolean | undefined },
): Promise<string[]> {
  const { hashesByDocumentId, unreadableDocumentIds } =
    await readDocumentContentWriteDependencyHashes(
      [documentId],
      executor,
      options,
    );
  const stored = storedDocumentId(documentId);
  if (unreadableDocumentIds.has(stored))
    throw new Error("Invalid stored write dependency hash");
  return hashesByDocumentId.get(stored) ?? [];
}

/**
 * `listDocumentContentWriteDependencyHashes` for several documents in one
 * statement. Every readable document has an entry, empty when it has no
 * dependency; an unreadable one has none, so its own read reports it.
 */
export async function listDocumentContentWriteDependencyHashesByDocumentId(
  documentIds: readonly string[],
  executor: DatabaseSession,
  options?: { readonly includeContentKeyBundles?: boolean | undefined },
): Promise<Map<string, string[]>> {
  const { hashesByDocumentId, unreadableDocumentIds } =
    await readDocumentContentWriteDependencyHashes(
      documentIds,
      executor,
      options,
    );
  return new Map(
    [...new Set(documentIds)]
      .filter(
        (documentId) =>
          !unreadableDocumentIds.has(storedDocumentId(documentId)),
      )
      .map((documentId) => [
        documentId,
        hashesByDocumentId.get(storedDocumentId(documentId)) ?? [],
      ]),
  );
}
