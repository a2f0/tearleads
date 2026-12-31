import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import { parseWalLsn } from "@tearleads/validators/util";
import {
  traceSyncRouteOnDatabase,
  withManagedApiDatabase,
} from "../../../../test/helpers/documents/primaryOnlyFixtures";
import { listStoredDocumentUpdateIds } from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { commitLsnEvents } from "../../../../test/helpers/syncQueryTrace";
import { readCurrentCommitLsn } from "../../../documents/commitLsn";

const { API_DATABASE } = process.env;
const pgTest = test.skipIf(API_DATABASE !== "postgres");

pgTest.each(["absent", "unknown", "replica", "cached", "proxy"] as const)(
  "%s routing keeps real WAL fences and rolls back refused writes",
  (mode) =>
    withManagedApiDatabase(
      (connectionString) =>
        mode === "absent"
          ? undefined
          : {
              connectionString,
              transport: mode === "proxy" ? "proxy" : "direct",
              readTarget:
                mode === "replica"
                  ? "replica"
                  : mode === "unknown"
                    ? "unknown"
                    : "primary",
              queryCache: mode === "cached" ? "enabled" : "disabled",
            },
      async (managedDb) => {
        const {
          created: document,
          owner,
          root,
        } = await registeredRootDocument();
        const signed = await createSignedDocumentSyncRequest({
          owner,
          root,
          created: document,
        });
        const post = (minLsn: string) =>
          traceSyncRouteOnDatabase({
            database: managedDb,
            documentId: document.id,
            request: {
              ...signed.request,
              minLsn,
              supportsPullPagination: true,
            },
            token: owner.token,
          });
        const rejected = await post("FFFFFFFF/FFFFFFFF");
        expect(rejected.result.status).toBe(503);
        expect(await rejected.result.json()).toEqual({
          error: "Requested minimum commit LSN has not been reached",
        });
        expect(
          commitLsnEvents(rejected.events).map(({ scope }) => scope),
        ).toEqual(["transaction"]);
        expect(rejected.events).toContainEqual({ kind: "rolledBack" });
        expect(await listStoredDocumentUpdateIds(document.id)).toEqual([]);
        const accepted = await post(await readCurrentCommitLsn(db));
        expect(accepted.result.status).toBe(200);
        const response = (await accepted.result.json()) as DocumentSyncResponse;
        expect(response.commitLsnMode).toBe("tracked");
        if (response.commitLsn === null)
          throw new Error("Expected tracked checkpoint");
        expect(parseWalLsn(response.commitLsn)).toBeGreaterThan(0n);
        expect(response.acceptedOutgoingUpdateIds).toEqual([signed.updateId]);
        expect(
          commitLsnEvents(accepted.events).map(({ scope }) => scope),
        ).toEqual(["transaction", "root"]);
      },
    ),
);
