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

function bindAsyncQuerySpec<A extends readonly unknown[], R>(
  spec: QueryRpcSpec<A, R>,
  callJson: AsyncCallJson,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    const [method, params] = spec.call(...args);
    return spec.decode(await callJson(method, params));
  };
}

export function createAsyncQueryMethods(
  callJson: AsyncCallJson,
): Asyncify<EngineQueryMethods> {
  const s = QUERY_RPC_SPECS;
  const b = <A extends readonly unknown[], R>(spec: QueryRpcSpec<A, R>) =>
    bindAsyncQuerySpec(spec, callJson);
  return {
    bootstrapLocalRootContainer: b(s.bootstrapLocalRootContainer),
    deleteBlobThumbnail: b(s.deleteBlobThumbnail),
    dismissLocalSyncNotice: b(s.dismissLocalSyncNotice),
    getBlobThumbnail: b(s.getBlobThumbnail),
    getBoundUserId: b(s.getBoundUserId),
    getDatabaseCharacteristics: b(s.getDatabaseCharacteristics),
    listAllDocuments: b(s.listAllDocuments),
    listBlobsNeedingThumbnails: b(s.listBlobsNeedingThumbnails),
    listCalendarSources: b(s.listCalendarSources),
    listContactIdentityCandidates: b(s.listContactIdentityCandidates),
    listLocalOrganizations: b(s.listLocalOrganizations),
    listPendingWrites: b(s.listPendingWrites),
    loadDocumentSummary: b(s.loadDocumentSummary),
    queryCalendarDetailed: b(s.queryCalendarDetailed),
    recordBlobThumbnail: b(s.recordBlobThumbnail),
    searchDocumentsDetailed: b(s.searchDocumentsDetailed),
    setIdentityAccountBinding: b(s.setIdentityAccountBinding),
  };
}
