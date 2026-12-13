import { loadDocumentIdentityCandidates } from "@tearleads/app-domain/stores/documents/documentIdentityCandidates";
import {
  deriveStableDocumentId,
  type EngineClient,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { getSelfContactLocalId } from "./selfContact";

export interface CurrentSelfContactIdentity {
  readonly documentId: string;
  readonly localId: string;
  readonly localIds: ReadonlySet<string>;
}

function collectSelfContactLocalIds(
  localId: string,
  documentId: string,
  aliases: ReadonlyArray<{
    readonly documentId: string | null;
    readonly localId: string;
    readonly recoveryDocumentId: string | null;
  }>,
): ReadonlySet<string> {
  const localIds = new Set([localId]);
  for (const alias of aliases) {
    // Persisted identity takes precedence over planned local birth identity.
    // Read the whole document namespace: an alias can live outside Contacts.
    const persistedId = alias.documentId ?? alias.recoveryDocumentId;
    if (persistedId === documentId || persistedId === null) {
      localIds.add(alias.localId);
    } else {
      localIds.delete(alias.localId);
    }
  }
  return localIds;
}

export async function loadCurrentSelfContactIdentity(
  execSql: ExecSql,
  fingerprint: string,
): Promise<CurrentSelfContactIdentity> {
  const localId = getSelfContactLocalId(fingerprint);
  const documentId = await deriveStableDocumentId(localId);
  const aliases = await loadDocumentIdentityCandidates(execSql, documentId, [
    localId,
  ]);
  return {
    documentId,
    localId,
    localIds: collectSelfContactLocalIds(localId, documentId, aliases),
  };
}

export async function loadCurrentSelfContactIdentityFromEngine(
  client: EngineClient,
  fingerprint: string,
): Promise<CurrentSelfContactIdentity> {
  const localId = getSelfContactLocalId(fingerprint);
  const documentId = await deriveStableDocumentId(localId);
  const response = await client.dispatch({
    method: "listContactIdentityCandidates",
    options: {
      documentId,
      localIds: [localId],
    },
  });
  const aliases =
    response.kind === "contactIdentityCandidates" ? response.candidates : [];
  return {
    documentId,
    localId,
    localIds: collectSelfContactLocalIds(localId, documentId, aliases),
  };
}
