import { afterEach, beforeEach, expect, test } from "bun:test";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import { encodeVersionVectorCounters } from "@tearleads/loro";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import { DocumentLaneRevalidationRepository } from "../../data/persistence/container-contents/documentLaneRevalidationRepository";
import { DocumentListingRevalidationRepository } from "../../data/persistence/documents/documentListingRevalidationRepository";
import {
  createDomainScope,
  type DomainScope,
} from "../../data/shared/domainScope";
import { documentTables } from "../../data/sqlite/schema/documentRecordSchema";
import { type ExecSql, ensureSqlTables } from "../../data/sqlite/sqlSchema";
import { getOrCreateTreeCatchUp } from "../../stores/container-contents";
import { getOrCreateDocumentListingCoverage } from "../../stores/documents";
import { registerDocumentStore } from "../../stores/documents/registry";
import { registerDocumentStoreLoadedRecord } from "../../stores/documents/savedElsewhere";
import { registerDocumentStoreScopeSignals } from "../../stores/documents/scopeSignals";
import type { DocumentStoreFacade } from "../../stores/documents/types";
import type { LocalProjectionStore } from "../../stores/local-projection";
import {
  createListingCoverageHost,
  installDocumentListingAuthority,
} from "./listingCoverageHost";

const LOADED = encodeVersionVectorCounters({ "7": 4 });
const SAVED_ELSEWHERE = encodeVersionVectorCounters({ "7": 4, "9": 2 });

let close: () => void = () => undefined;
let execSql: ExecSql;
let domainScope: DomainScope;

beforeEach(async () => {
  const database = await createTestExecSql(`host-${crypto.randomUUID()}`);
  close = database.close;
  execSql = database.execSql;
  await ensureSqlTables(execSql, documentTables);
  domainScope = createDomainScope();
});

afterEach(() => close());

/** An open store whose record this runtime loaded at `LOADED`. */
async function openStore(
  localId: string,
  persistedFrontier: string,
  documentId = `document-${localId}`,
) {
  await execSql(
    `INSERT INTO documents (app_kind, local_id, document_id,
       snapshot_end_version, updated_at)
     VALUES ('documents', ?, ?, ?, '2026-11-25T00:00:00.000Z')`,
    [localId, documentId, persistedFrontier],
  );
  let remoteSyncs = 0;
  const store = {
    requestRemoteSync: () => {
      remoteSyncs += 1;
    },
  } as unknown as DocumentStoreFacade;
  registerDocumentStoreLoadedRecord(store, () => ({
    localId,
    lacks: (frontier) => frontier !== LOADED,
  }));
  registerDocumentStore(domainScope, localId, store, documentId);
  return { documentId, remoteSyncs: () => remoteSyncs };
}

function hostFor(input: {
  readonly dbStatus?: "ready" | "idle";
  readonly scope?: DomainScope;
}) {
  const fixture = createWorkflowInputFixture({
    apiClient: createMockApiClient({}),
    dbStatus: input.dbStatus,
    domainScope: input.scope ?? domainScope,
    execSql,
  });
  return createListingCoverageHost(
    createInternalRuntimeFixture(() => fixture),
    domainScope,
  );
}

test("a catch-up asks the stores a listing owes and the stores another tab saved past", async () => {
  // A listing in this tab or another left this debt unsettled.
  const owed = await openStore("owed", LOADED);
  await new DocumentListingRevalidationRepository(execSql).request([
    {
      accessEpoch: 1,
      documentId: owed.documentId,
      localId: "owed",
      updateCount: 3,
    },
  ]);
  // Another tab listed this row, pulled the edit, and settled the debt.
  const savedElsewhere = await openStore("saved-elsewhere", SAVED_ELSEWHERE);
  const current = await openStore("current", LOADED);

  await hostFor({}).requestOwedDocumentReads?.();

  expect(owed.remoteSyncs()).toBe(1);
  expect(savedElsewhere.remoteSyncs()).toBe(1);
  expect(current.remoteSyncs()).toBe(0);
});

test("a catch-up asks no store for a debt another record of its document owes", async () => {
  // After a relink this store holds the document; the record it displaced
  // still owes a read, and its store never opened.
  const owner = await openStore("owner", LOADED, "document-shared");
  await execSql(
    `INSERT INTO documents (app_kind, local_id, document_id,
       snapshot_end_version, updated_at)
     VALUES ('documents', 'displaced', 'document-shared', ?, '2026-11-25T00:00:00.000Z')`,
    [LOADED],
  );
  const repository = new DocumentListingRevalidationRepository(execSql);
  await repository.request([
    {
      accessEpoch: 1,
      documentId: "document-shared",
      localId: "displaced",
      updateCount: 3,
    },
  ]);

  await hostFor({}).requestOwedDocumentReads?.();

  // The owner's pull would find no debt of its own to settle.
  expect(owner.remoteSyncs()).toBe(0);
  // The displaced record still holds its document, so its debt stays for
  // its store to pay when it opens.
  expect(await repository.listOwed()).toEqual([
    { documentId: "document-shared", localId: "displaced" },
  ]);
});

test("a catch-up forgets the lane listings owed to containers it does not store", async () => {
  const lanes = new DocumentLaneRevalidationRepository(execSql);
  // A tree listing owed this lane before its row was refused.
  await lanes.request(["never-stored"]);

  await hostFor({}).requestOwedDocumentReads?.();

  expect(await lanes.listOwedContainerIds()).toEqual(new Set());
});

test("a catch-up of another scope or an unready database asks nothing", async () => {
  const savedElsewhere = await openStore("saved-elsewhere", SAVED_ELSEWHERE);

  await hostFor({ scope: createDomainScope() }).requestOwedDocumentReads?.();
  await hostFor({ dbStatus: "idle" }).requestOwedDocumentReads?.();

  expect(savedElsewhere.remoteSyncs()).toBe(0);
});

test("a catch-up asks open stores still awaiting attachment copies for a pull", async () => {
  const missingAttachment = await openStore("missing-attachment", LOADED);
  const hydrated = await openStore("hydrated", LOADED);
  const missingStore = {
    requestRemoteSync: () => {
      missingAttachmentSyncs += 1;
    },
  } as unknown as DocumentStoreFacade;
  let missingAttachmentSyncs = 0;
  registerDocumentStoreScopeSignals(missingStore, {
    awaitsAttachmentCopy: () => true,
    deliverRemoteEvents: () => undefined,
    syncConnection: () => undefined,
  });
  registerDocumentStore(
    domainScope,
    "missing-attachment-store",
    missingStore,
    "document-missing-attachment-store",
  );

  await hostFor({}).requestOwedDocumentReads?.();

  expect(missingAttachmentSyncs).toBe(1);
  expect(missingAttachment.remoteSyncs()).toBe(0);
  expect(hydrated.remoteSyncs()).toBe(0);
});

test("the catch-up asks the scope's tree crawl whether it vouches", async () => {
  const host = hostFor({});
  const treeCatchUp = getOrCreateTreeCatchUp(domainScope);

  // No acknowledged connection has owed a crawl yet: nothing vouches.
  expect(await host.whenTreeCrawlSettles?.()).toBe(false);

  treeCatchUp.crawlOwed();
  const settled = host.whenTreeCrawlSettles?.();
  treeCatchUp.crawlSettled(true);
  expect(await settled).toBe(true);
});

test("listing coverage includes reconcilable system containers and covers roster profiles only at admin access", () => {
  const organizationId = "organization-1";
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(organizationId);
  const node = (
    id: string,
    systemSlot: string | null,
    effectiveAccessLevel: "admin" | "read" | "write" = "admin",
  ) => ({
    effectiveAccessLevel,
    id,
    metadataDocumentId: `metadata-${id}`,
    organizationId,
    systemSlot,
  });
  const store = {
    getSnapshot: () => ({
      containers: [
        node("folder", null),
        node("contacts", "sys_v1_contacts"),
        node("roster-profiles-admin", rosterSlot, "admin"),
        node("roster-profiles-read", rosterSlot, "read"),
        node("roster-profiles-write", rosterSlot, "write"),
        {
          effectiveAccessLevel: "admin",
          id: "local-only",
          metadataDocumentId: null,
          organizationId,
          systemSlot: null,
        },
      ],
    }),
  } as unknown as LocalProjectionStore;
  const fixture = createWorkflowInputFixture({
    apiClient: createMockApiClient({}),
    auth: { organizationId },
    domainScope,
    execSql,
  });
  const remove = installDocumentListingAuthority({
    domainScope,
    runtimeService: createInternalRuntimeFixture(() => fixture),
    store,
  });
  const coverage = getOrCreateDocumentListingCoverage(domainScope);

  expect(coverage.coversContainer("folder")).toBe(true);
  expect(coverage.coversContainer("contacts")).toBe(true);
  expect(coverage.coversContainer("roster-profiles-admin")).toBe(true);
  expect(coverage.coversContainer("roster-profiles-read")).toBe(false);
  expect(coverage.coversContainer("roster-profiles-write")).toBe(false);
  expect(coverage.coversContainer("local-only")).toBe(false);
  remove();
});
