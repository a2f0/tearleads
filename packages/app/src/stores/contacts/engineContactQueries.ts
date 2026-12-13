import type { EngineClient } from "@tearleads/client-sdk";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";
import {
  listEngineAllDocuments,
  loadEngineDocumentSummary,
} from "../../providers/engine/engineDocumentQueries";
import { parseEngineAccessLevel } from "../../providers/engine/engineDocumentQueryMappers";

export interface EngineContactDocumentRecord {
  readonly containerId: string | null;
  readonly documentId: string | null;
  readonly effectiveAccessLevel: ContainerAccessLevel;
  readonly recoveryDocumentId: string | null;
  readonly snapshotEndVersion: string;
}

export async function loadEngineProjectedContacts(
  client: EngineClient,
  containerId: string,
): Promise<ContactEntry[]> {
  const [contactsRes, summaries] = await Promise.all([
    client.dispatch({ containerId, method: "listContacts" }),
    listEngineAllDocuments(client, { containerId }),
  ]);
  if (contactsRes.kind !== "contacts") {
    return [];
  }
  const summaryById = new Map(
    summaries.map((summary) => [summary.id, summary]),
  );
  return contactsRes.contacts.map((contact) => {
    const summary = summaryById.get(contact.localId);
    const canWrite = summary ? summary.effectiveAccessLevel !== "read" : false;
    return {
      ...(contact.birthday ? { birthday: contact.birthday } : {}),
      canWrite,
      documentId: contact.documentId ?? summary?.documentId ?? null,
      encapsulationPublicKey: contact.encapsulationPublicKey,
      firstName: contact.firstName,
      id: contact.localId,
      isSelf: contact.isSelf,
      lastName: contact.lastName,
      nickname: contact.nickname,
      userId: contact.userId,
    };
  });
}

export async function loadEngineDocumentIdentityCandidates(
  client: EngineClient,
  documentId: string,
  localIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<{ readonly localId: string }>> {
  const response = await client.dispatch({
    method: "listContactIdentityCandidates",
    options: { documentId, localIds },
  });
  if (response.kind !== "contactIdentityCandidates") {
    return [];
  }
  return response.candidates.map((candidate) => ({
    localId: candidate.localId,
  }));
}

export async function findEngineLocalIdByDocumentId(
  client: EngineClient,
  documentId: string,
): Promise<string | null> {
  const response = await client.dispatch({
    method: "listContactIdentityCandidates",
    options: { documentId },
  });
  if (response.kind !== "contactIdentityCandidates") {
    return null;
  }
  const match = response.candidates.find(
    (candidate) => candidate.documentId === documentId,
  );
  return match?.localId ?? null;
}

export async function loadEngineContactDocumentRecord(
  client: EngineClient,
  localId: string,
): Promise<EngineContactDocumentRecord | null> {
  const [summary, readRes, candidatesRes] = await Promise.all([
    loadEngineDocumentSummary(client, localId).catch(() => null),
    client.dispatch({ localId, method: "readDocument" }).catch(() => null),
    client
      .dispatch({
        method: "listContactIdentityCandidates",
        options: { localIds: [localId] },
      })
      .catch(() => null),
  ]);
  const candidate =
    candidatesRes?.kind === "contactIdentityCandidates"
      ? (candidatesRes.candidates.find((item) => item.localId === localId) ??
        null)
      : null;
  const readDoc = readRes?.kind === "documentRead" ? readRes.document : null;
  if (!summary && !readDoc && !candidate) {
    return null;
  }
  return {
    containerId: summary?.containerId ?? candidate?.containerId ?? null,
    documentId: summary?.documentId ?? candidate?.documentId ?? null,
    effectiveAccessLevel:
      parseEngineAccessLevel(summary?.effectiveAccessLevel) ?? "read",
    recoveryDocumentId: candidate?.recoveryDocumentId ?? null,
    snapshotEndVersion: readDoc?.versionVector ?? "",
  };
}
