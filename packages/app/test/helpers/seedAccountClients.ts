import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/provisionedSystemContainers";
import {
  createMemoryBlobStore,
  LEGAL_TERMS_VERSION,
  Tearleads,
} from "@tearleads/client-sdk";
import type { ExecSqlClientLike } from "@tearleads/client-sdk/sqlite";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { SeedAccountDatabase } from "../../src/providers/seed/engineSeedAccounts";
import { createBrowserSeedAccounts } from "./browserSeedAccounts";

type TestExecSql = Awaited<ReturnType<typeof createTestExecSql>>;

/** The SDK's database client over a test SQLite database. */
function execSqlClient(db: TestExecSql): ExecSqlClientLike {
  return {
    async exec({ bind, rowMode, sql }) {
      return {
        rows: await db.execSql(sql, bind, rowMode ? { rowMode } : undefined),
      };
    },
  };
}

/** A registered, signed-in account over a test database, as a page has. */
export async function createOnlineSeedClient(id: string) {
  const db = await createTestExecSql(id);
  const sdk = new Tearleads({
    apiBaseUrl: "http://localhost:3001",
    blobStore: createMemoryBlobStore(),
    database: { client: execSqlClient(db), id },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    logger: { log: () => undefined, logError: () => undefined },
    online: true,
    provisionedSystemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS,
  });
  await sdk.identity.setKeyPairs({
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
  });
  await sdk.session.bootstrapLocalRootContainer();
  const registered = await sdk.session.registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  if (
    !registered ||
    "status" in registered ||
    !(await sdk.session.login(registered.challenge))
  ) {
    sdk.dispose();
    db.close();
    throw new Error("Test client registration or login failed");
  }
  return { db, sdk };
}

/** The test API's derived accounts, each over a test database of its own. */
export function createTestSeedAccounts(signal: AbortSignal) {
  const opened: string[] = [];
  const openDatabase = async (): Promise<SeedAccountDatabase> => {
    const id = `seed-account-${opened.length}`;
    opened.push(id);
    const db = await createTestExecSql(id);
    return { client: execSqlClient(db), close: () => db.close(), id };
  };
  const accounts = createBrowserSeedAccounts({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    apiBaseUrl: "http://localhost:3001",
    detectDeviceDescriptor: async () => ({ os: null, platform: "web" }),
    identityLinkUrl: "http://localhost:3000",
    openDatabase,
    signal,
  });
  return { accounts, opened };
}
