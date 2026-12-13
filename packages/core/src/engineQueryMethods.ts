import {
  decodeBlobsNeedingThumbnails,
  decodeBlobThumbnailRecord,
  decodeBootstrapLocalRoot,
  decodeContactIdentityCandidates,
  decodeDatabaseCharacteristics,
  decodeDismissLocalSyncNotice,
  decodeIdentityAccountBinding,
  decodeListAllDocuments,
  decodeListCalendarSources,
  decodeLocalOrganizations,
  decodePendingWrites,
  decodeQueryCalendarDetailed,
  decodeSearchDocumentsDetailed,
} from "./engineQueryDecoders";
import type { EngineQueryMethods } from "./engineQueryTypes";
import {
  decodeDocumentSummary,
  optStringOrNull,
  prop,
  reqBoolean,
  reqString,
} from "./engineWasmDecoders";

type SyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

type AsyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type Asyncify<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : T[K];
};

type QueryRpcSpec<A extends readonly unknown[], R> = {
  readonly call: (...args: A) => readonly [string, Record<string, unknown>];
  readonly decode: (raw: Record<string, unknown>) => R;
};

type QueryRpcTable = {
  readonly [K in keyof EngineQueryMethods]: QueryRpcSpec<
    Parameters<EngineQueryMethods[K]>,
    ReturnType<EngineQueryMethods[K]>
  >;
};

function decodeNullableDocSummary(res: Record<string, unknown>) {
  const raw = prop(res, "document");
  return raw === null || raw === undefined ? null : decodeDocumentSummary(raw);
}

function decodeNullableThumbnail(res: Record<string, unknown>) {
  const raw = prop(res, "thumbnail");
  return raw === null || raw === undefined
    ? null
    : decodeBlobThumbnailRecord(raw);
}

function decodeDeleteThumbnail(res: Record<string, unknown>) {
  return {
    deleted: reqBoolean(res, "deleted", "deleteBlobThumbnail"),
    storageKey: reqString(res, "storageKey", "deleteBlobThumbnail"),
  };
}

function optParams(options?: object): Record<string, unknown> {
  return options ? { ...options } : {};
}

const QUERY_RPC_SPECS: QueryRpcTable = {
  bootstrapLocalRootContainer: {
    call: (options) => ["bootstrapLocalRootContainer", optParams(options)],
    decode: decodeBootstrapLocalRoot,
  },
  deleteBlobThumbnail: {
    call: (storageKey) => ["deleteBlobThumbnail", { storageKey }],
    decode: decodeDeleteThumbnail,
  },
  dismissLocalSyncNotice: {
    call: (id) => ["dismissLocalSyncNotice", { id }],
    decode: decodeDismissLocalSyncNotice,
  },
  getBlobThumbnail: {
    call: (storageKey) => ["getBlobThumbnail", { storageKey }],
    decode: decodeNullableThumbnail,
  },
  getBoundUserId: {
    call: (identityTrustDomain, signingKeyFingerprint) => [
      "getBoundUserId",
      { identityTrustDomain, signingKeyFingerprint },
    ],
    decode: (res) => optStringOrNull(res, "userId", "getBoundUserId"),
  },
  getDatabaseCharacteristics: {
    call: () => ["getDatabaseCharacteristics", {}],
    decode: decodeDatabaseCharacteristics,
  },
  listAllDocuments: {
    call: (options) => ["listAllDocuments", optParams(options)],
    decode: decodeListAllDocuments,
  },
  listBlobsNeedingThumbnails: {
    call: (options) => ["listBlobsNeedingThumbnails", optParams(options)],
    decode: decodeBlobsNeedingThumbnails,
  },
  listCalendarSources: {
    call: (options) => ["listCalendarSources", optParams(options)],
    decode: decodeListCalendarSources,
  },
  listContactIdentityCandidates: {
    call: (options) => ["listContactIdentityCandidates", optParams(options)],
    decode: decodeContactIdentityCandidates,
  },
  listLocalOrganizations: {
    call: (requesterUserId) => [
      "listLocalOrganizations",
      requesterUserId !== undefined ? { requesterUserId } : {},
    ],
    decode: decodeLocalOrganizations,
  },
  listPendingWrites: {
    call: (options) => ["listPendingWrites", optParams(options)],
    decode: decodePendingWrites,
  },
  loadDocumentSummary: {
    call: (localId, options) => [
      "loadDocumentSummary",
      {
        localId,
        ...(options?.requireHydrated !== undefined
          ? { requireHydrated: options.requireHydrated }
          : {}),
      },
    ],
    decode: decodeNullableDocSummary,
  },
  queryCalendarDetailed: {
    call: (options) => ["queryCalendar", { ...options }],
    decode: decodeQueryCalendarDetailed,
  },
  recordBlobThumbnail: {
    call: (input) => ["recordBlobThumbnail", { ...input }],
    decode: decodeBlobThumbnailRecord,
  },
  searchDocumentsDetailed: {
    call: (options) => ["searchDocuments", { ...options }],
    decode: decodeSearchDocumentsDetailed,
  },
  setIdentityAccountBinding: {
    call: (input) => ["setIdentityAccountBinding", { ...input }],
    decode: decodeIdentityAccountBinding,
  },
};

function bindSyncSpec<A extends readonly unknown[], R>(
  spec: QueryRpcSpec<A, R>,
  callJson: SyncCallJson,
): (...args: A) => R {
  return (...args: A) => {
    const [method, params] = spec.call(...args);
    return spec.decode(callJson(method, params));
  };
}

function bindAsyncSpec<A extends readonly unknown[], R>(
  spec: QueryRpcSpec<A, R>,
  callJson: AsyncCallJson,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    const [method, params] = spec.call(...args);
    return spec.decode(await callJson(method, params));
  };
}

export function createEngineQueryMethods(
  callJson: SyncCallJson,
): EngineQueryMethods {
  return {
    bootstrapLocalRootContainer: bindSyncSpec(
      QUERY_RPC_SPECS.bootstrapLocalRootContainer,
      callJson,
    ),
    deleteBlobThumbnail: bindSyncSpec(
      QUERY_RPC_SPECS.deleteBlobThumbnail,
      callJson,
    ),
    dismissLocalSyncNotice: bindSyncSpec(
      QUERY_RPC_SPECS.dismissLocalSyncNotice,
      callJson,
    ),
    getBlobThumbnail: bindSyncSpec(QUERY_RPC_SPECS.getBlobThumbnail, callJson),
    getBoundUserId: bindSyncSpec(QUERY_RPC_SPECS.getBoundUserId, callJson),
    getDatabaseCharacteristics: bindSyncSpec(
      QUERY_RPC_SPECS.getDatabaseCharacteristics,
      callJson,
    ),
    listAllDocuments: bindSyncSpec(QUERY_RPC_SPECS.listAllDocuments, callJson),
    listBlobsNeedingThumbnails: bindSyncSpec(
      QUERY_RPC_SPECS.listBlobsNeedingThumbnails,
      callJson,
    ),
    listCalendarSources: bindSyncSpec(
      QUERY_RPC_SPECS.listCalendarSources,
      callJson,
    ),
    listContactIdentityCandidates: bindSyncSpec(
      QUERY_RPC_SPECS.listContactIdentityCandidates,
      callJson,
    ),
    listLocalOrganizations: bindSyncSpec(
      QUERY_RPC_SPECS.listLocalOrganizations,
      callJson,
    ),
    listPendingWrites: bindSyncSpec(
      QUERY_RPC_SPECS.listPendingWrites,
      callJson,
    ),
    loadDocumentSummary: bindSyncSpec(
      QUERY_RPC_SPECS.loadDocumentSummary,
      callJson,
    ),
    queryCalendarDetailed: bindSyncSpec(
      QUERY_RPC_SPECS.queryCalendarDetailed,
      callJson,
    ),
    recordBlobThumbnail: bindSyncSpec(
      QUERY_RPC_SPECS.recordBlobThumbnail,
      callJson,
    ),
    searchDocumentsDetailed: bindSyncSpec(
      QUERY_RPC_SPECS.searchDocumentsDetailed,
      callJson,
    ),
    setIdentityAccountBinding: bindSyncSpec(
      QUERY_RPC_SPECS.setIdentityAccountBinding,
      callJson,
    ),
  };
}

export function createAsyncQueryMethods(
  callJson: AsyncCallJson,
): Asyncify<EngineQueryMethods> {
  return {
    bootstrapLocalRootContainer: bindAsyncSpec(
      QUERY_RPC_SPECS.bootstrapLocalRootContainer,
      callJson,
    ),
    deleteBlobThumbnail: bindAsyncSpec(
      QUERY_RPC_SPECS.deleteBlobThumbnail,
      callJson,
    ),
    dismissLocalSyncNotice: bindAsyncSpec(
      QUERY_RPC_SPECS.dismissLocalSyncNotice,
      callJson,
    ),
    getBlobThumbnail: bindAsyncSpec(QUERY_RPC_SPECS.getBlobThumbnail, callJson),
    getBoundUserId: bindAsyncSpec(QUERY_RPC_SPECS.getBoundUserId, callJson),
    getDatabaseCharacteristics: bindAsyncSpec(
      QUERY_RPC_SPECS.getDatabaseCharacteristics,
      callJson,
    ),
    listAllDocuments: bindAsyncSpec(QUERY_RPC_SPECS.listAllDocuments, callJson),
    listBlobsNeedingThumbnails: bindAsyncSpec(
      QUERY_RPC_SPECS.listBlobsNeedingThumbnails,
      callJson,
    ),
    listCalendarSources: bindAsyncSpec(
      QUERY_RPC_SPECS.listCalendarSources,
      callJson,
    ),
    listContactIdentityCandidates: bindAsyncSpec(
      QUERY_RPC_SPECS.listContactIdentityCandidates,
      callJson,
    ),
    listLocalOrganizations: bindAsyncSpec(
      QUERY_RPC_SPECS.listLocalOrganizations,
      callJson,
    ),
    listPendingWrites: bindAsyncSpec(
      QUERY_RPC_SPECS.listPendingWrites,
      callJson,
    ),
    loadDocumentSummary: bindAsyncSpec(
      QUERY_RPC_SPECS.loadDocumentSummary,
      callJson,
    ),
    queryCalendarDetailed: bindAsyncSpec(
      QUERY_RPC_SPECS.queryCalendarDetailed,
      callJson,
    ),
    recordBlobThumbnail: bindAsyncSpec(
      QUERY_RPC_SPECS.recordBlobThumbnail,
      callJson,
    ),
    searchDocumentsDetailed: bindAsyncSpec(
      QUERY_RPC_SPECS.searchDocumentsDetailed,
      callJson,
    ),
    setIdentityAccountBinding: bindAsyncSpec(
      QUERY_RPC_SPECS.setIdentityAccountBinding,
      callJson,
    ),
  };
}
