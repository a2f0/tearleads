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

const dependencyHashRowSchema = z.object({ hash: z.string() });

/** Transfer unique signed path hashes, not every retained ciphertext header. */
export async function listDocumentContentWriteDependencyHashes(
  documentId: string,
  executor: DatabaseSession,
  options?: { readonly includeContentKeyBundles?: boolean | undefined },
): Promise<string[]> {
  const documentUuid = uuidValue(documentId);
  const contentKeyUnions = options?.includeContentKeyBundles
    ? sql`
      union
      select dependency.value as hash
      from ${documentContentKeyEpochs}
      cross join jsonb_array_elements_text(${documentContentKeyEpochs.signedBundle}->'openingContainerManifestHashes') as dependency(value)
      where ${documentContentKeyEpochs.documentId} = ${documentUuid}
      union
      select dependency.value as hash
      from ${documentContentKeyEpochs}
      cross join jsonb_array_elements_text(${documentContentKeyEpochs.signedBundle}->'authorizingManifestHashes') as dependency(value)
      where ${documentContentKeyEpochs.documentId} = ${documentUuid}
    `
    : sql``;
  const result = await executor.execute(sql`
    select dependency.value as hash
    from ${documentContentWriteHeaders}
    cross join ${dependencyValues(sql`${documentContentWriteHeaders.header}`)}
    where ${documentContentWriteHeaders.documentId} = ${documentUuid}
    union
    select dependency.value as hash
    from ${blobContentWriteHeaders}
    inner join ${attachmentBindings}
      on ${attachmentBindings.blobId} = ${blobContentWriteHeaders.blobId}
    cross join ${dependencyValues(sql`${blobContentWriteHeaders.header}`)}
    where ${attachmentBindings.documentId} = ${documentUuid}
    ${contentKeyUnions}
  `);
  return result.rows
    .map((row) => {
      const parsed = dependencyHashRowSchema.safeParse(row);
      if (!parsed.success)
        throw new Error("Invalid stored write dependency hash");
      return parsed.data.hash;
    })
    .sort();
}
