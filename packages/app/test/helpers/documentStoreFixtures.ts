import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  createDocumentsWorkflowRuntime,
  createDomainScope,
  type DocumentsRuntime,
} from "@tearleads/client-sdk";
import { createMockApiClient } from "@tearleads/test-utils";
import { createFixtureBlobStore } from "./documentStoreBlobStore";
import { emptyDatabaseExecSql } from "./emptyDatabaseExecSql";

type RuntimeInput = Parameters<typeof createDocumentsWorkflowRuntime>[0];
type RuntimeInputOverrides = {
  apiClient?: RuntimeInput["apiClient"];
  auth?: Partial<RuntimeInput["auth"]>;
  crypto?: Partial<RuntimeInput["crypto"]>;
  infra?: Partial<RuntimeInput["infra"]>;
  state?: Partial<RuntimeInput["state"]>;
  util?: Partial<RuntimeInput["util"]>;
};

export function createDocumentStoreRuntime(
  overrides: RuntimeInputOverrides = {},
): DocumentsRuntime {
  return createDocumentsWorkflowRuntime({
    apiClient: overrides.apiClient ?? createMockApiClient(),
    auth: {
      isAuthenticated: false,
      organizationId: null,
      userId: null,
      ...overrides.auth,
    },
    crypto: {
      encapsulationKeyPair: null,
      signingFingerprint: null,
      signingKeyPair: null,
      ...overrides.crypto,
    },
    infra: {
      blobStore: createFixtureBlobStore(),
      dbStatus: "ready",
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      execSql: emptyDatabaseExecSql,
      ...overrides.infra,
    },
    resolveTrustedUserIdentity: async () => null,
    state: {
      containerId: "root-container",
      domainScope: createDomainScope(),
      events: [],
      online: false,
      ...overrides.state,
    },
    util: {
      log: () => {},
      reportSecurityIncident: async () => undefined,
      ...overrides.util,
    },
  });
}
