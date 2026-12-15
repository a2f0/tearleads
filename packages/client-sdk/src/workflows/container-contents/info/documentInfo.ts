import { bytesToBase64 } from "@tearleads/encoding";
import { exportFullHistorySnapshot } from "@tearleads/loro";
import type {
  DocumentWriterProjectionResponse,
  ListDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import { eq, sql } from "drizzle-orm";
import { DEFAULT_DOCUMENT_KIND } from "../../../data/documents/documentConstants";
import {
  documentAvatarSql,
  readDocumentListAvatar,
} from "../../../data/persistence/container-contents/documentAvatarColumn";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import { documentProjection } from "../../../data/sqlite/schema/documentProjectionSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { loadPersistedDocumentContent } from "../../documents";
import {
  type DocumentAttributionApi,
  loadReaderDocumentEditAttribution,
} from "../attribution/attributionVoids";
import { computeDocumentBlame } from "../attribution/documentCharacterBlame";
import { computeFieldBlame } from "../attribution/documentFieldBlame";
import { loadDocumentInfoAttachments } from "./documentInfoAttachments";
import {
  createFallbackLocalDocumentInfo,
  loadRemoteDocumentInfo,
  readRecordString,
} from "./documentInfoRemote";
import { loadDocumentInfoSyncDiagnostics } from "./documentInfoSyncDiagnostics";
import type {
  DocumentInfo,
  DocumentInfoAttachment,
  DocumentInfoLocalDetails,
  DocumentInfoRemoteMode,
} from "./documentInfoTypes";

// The avatar the info header shows; absent without one.
function avatarOf(json: string | null | undefined) {
  const avatar = readDocumentListAvatar({ avatar: json });
  return avatar ? { avatar } : {};
}

export type {
  DocumentInfo,
  DocumentInfoAttachment,
  DocumentInfoAuthorizingContainerPath,
  DocumentInfoLocalDetails,
  DocumentInfoRemoteAttachmentBinding,
  DocumentInfoRemoteDetails,
  DocumentInfoRemoteMode,
} from "./documentInfoTypes";

interface DocumentInfoApi extends DocumentAttributionApi {
  getDocumentWriterProjection: (
    documentId: string,
  ) => Promise<DocumentWriterProjectionResponse | null>;
  listDocumentAttachments: (
    documentId: string,
  ) => Promise<ListDocumentAttachmentsResponse | null>;
}

function readStoredManifestHash(
  value: string | null | undefined,
): string | null {
  if (!value) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(value);
    return readRecordString(parsed, "manifestHash");
  } catch {
    return null;
  }
}

async function loadLocalDocumentInfo(input: {
  execSql: ExecSql | null;
  localId: string;
}): Promise<{
  attachments: DocumentInfoAttachment[];
  contentSnapshot: string | null;
  local: DocumentInfoLocalDetails;
}> {
  const fallback = createFallbackLocalDocumentInfo(input.localId);

  if (!input.execSql) {
    return fallback;
  }

  await sqlDocumentsPersistence.ensureSchema(input.execSql);
  const { db } = getClientSQLitePersistenceRuntime(input.execSql);
  const [document, pendingUpdates, attachments, projectionRows, contentDoc] =
    await Promise.all([
      sqlDocumentsPersistence.loadDocument(input.execSql, input.localId),
      sqlDocumentsPersistence.listPendingUpdates(input.execSql, input.localId),
      loadDocumentInfoAttachments({
        execSql: input.execSql,
        localId: input.localId,
      }),
      db
        .select({
          avatar: sql<string | null>`${sql.raw(
            documentAvatarSql('"document_projection"."local_id"'),
          )}`,
          updatedAt: documentProjection.updatedAt,
        })
        .from(documentProjection)
        .where(eq(documentProjection.localId, input.localId))
        .limit(1),
      loadPersistedDocumentContent({
        execSql: input.execSql,
        localId: input.localId,
        persistence: sqlDocumentsPersistence,
      }).catch(() => null),
    ]);

  if (!document) {
    return fallback;
  }

  const pendingAttachments = attachments.filter(
    (attachment) => attachment.attachmentKind === "pending",
  );
  const pendingAttachmentByteLength = pendingAttachments.reduce(
    (total, attachment) => total + attachment.byteLength,
    0,
  );
  const syncDiagnostics = await loadDocumentInfoSyncDiagnostics({
    execSql: input.execSql,
    localId: document.id,
    localOnly: !document.documentId,
    pendingAttachmentByteLength,
    pendingAttachmentCount: pendingAttachments.length,
    pendingUpdateCount: pendingUpdates.length,
  });

  return {
    attachments,
    // Blame reads op-level provenance out of a serialized snapshot; export the
    // durable-history content for it. Degrades to null (blame unavailable)
    // rather than failing the Info panel.
    contentSnapshot: contentDoc
      ? bytesToBase64(exportFullHistorySnapshot(contentDoc))
      : null,
    local: {
      accessEpoch: document.accessEpoch,
      accessStateHash: document.accessStateHash ?? null,
      containerId: document.containerId,
      documentId: document.documentId,
      documentKind: document.documentKind ?? DEFAULT_DOCUMENT_KIND,
      hasContentKeyBundle: Boolean(document.contentKeyBundle),
      hasDocumentKekTargets: Boolean(document.documentKekTargets),
      hasDocumentManifestBundle: Boolean(document.documentManifestBundle),
      icon: document.icon ?? null,
      lastCommitLsn: document.lastCommitLsn ?? null,
      localDocumentManifestHash: readStoredManifestHash(
        document.documentManifestBundle,
      ),
      localId: document.id,
      ...syncDiagnostics,
      pendingAttachmentByteLength,
      pendingAttachmentCount: pendingAttachments.length,
      pendingUpdateCount: pendingUpdates.length,
      title: document.title ?? null,
      updatedAt: projectionRows[0]?.updatedAt ?? null,
      ...avatarOf(projectionRows[0]?.avatar),
    },
  };
}

export async function loadDocumentInfo(input: {
  apiClient: DocumentInfoApi;
  attributionRequestKey?: string | undefined;
  execSql?: ExecSql | null;
  localDocumentInfo?:
    | {
        readonly attachments: DocumentInfoAttachment[];
        readonly contentSnapshot: string | null;
        readonly local: DocumentInfoLocalDetails;
      }
    | undefined;
  localId: string;
  reportSecurityIncident: SecurityIncidentReporter;
  remoteInfoMode?: DocumentInfoRemoteMode | undefined;
}): Promise<DocumentInfo> {
  const { attachments, contentSnapshot, local } =
    input.localDocumentInfo ??
    (await loadLocalDocumentInfo({
      execSql: input.execSql ?? null,
      localId: input.localId,
    }));

  return loadRemoteDocumentInfo({
    apiClient: input.apiClient,
    attachments,
    attributionRequestKey: input.attributionRequestKey,
    computeBlame: (segments) => {
      const blame = computeDocumentBlame(contentSnapshot, segments);
      return {
        blameRanges: blame?.blameRanges ?? null,
        characterBlame: blame?.characterBlame ?? null,
        fieldBlame: computeFieldBlame(contentSnapshot, segments),
      };
    },
    loadAttribution: (documentId) =>
      loadReaderDocumentEditAttribution({
        apiClient: input.apiClient,
        documentId,
        execSql: input.execSql ?? null,
        requestKey: input.attributionRequestKey,
      }),
    local,
    localId: input.localId,
    remoteInfoMode: input.remoteInfoMode,
    reportSecurityIncident: input.reportSecurityIncident,
  });
}
