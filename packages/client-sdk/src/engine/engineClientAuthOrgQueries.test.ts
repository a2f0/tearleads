import { describe, expect, test } from "bun:test";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import type { CoLocatedSyncNetworkOptions } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
  type EngineWasmSyncStatus,
} from "./index";

const hasNative = isNativeLibraryAvailable();
const CLAIM_TOKEN = "claim-nonce-sdk-auth-org-0123456789abc";

async function waitFor<T>(
  predicate: () => T | undefined,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined) return val;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe.if(hasNative)(
  "EngineClient auth, org, sync, and query direct & remote transport parity",
  () => {
    test("executes bootstrap, diagnostics, enriched queries, thumbnails, and newly exposed sync ops over DirectEngineTransport", async () => {
      const host = openNativeMemoryEngine({
        blobEncryption: {
          key: new Uint8Array(32).fill(0x6b),
          namespace: "sdk-w6b-ns",
        },
        runtimePeerSeed: "sdk-w6b-peer",
      });
      const statuses: EngineWasmSyncStatus[] = [];
      const seenUrls: string[] = [];
      const fetchImpl: NonNullable<
        CoLocatedSyncNetworkOptions["fetchImpl"]
      > = async (input) => {
        const url = typeof input === "string" ? input : String(input);
        seenUrls.push(url);
        if (url.endsWith("/organization-memberships")) {
          return new Response(
            JSON.stringify({
              memberships: [
                {
                  isPersonalOrganizationOwner: true,
                  leaveRequestedAt: null,
                  organizationId: "org-w6b",
                  syncPaused: false,
                },
              ],
              revision: "rev-w6b",
            }),
            { headers: { "content-type": "application/json" }, status: 200 },
          );
        }
        if (url.endsWith("/containers/writer-projections/query")) {
          return new Response(
            JSON.stringify({
              bundles: {},
              omittedBundles: [],
              policyEvidenceByOrganization: {},
              results: [
                {
                  containerId: "srv-ctr-1",
                  failure: { code: "not_found", error: "missing", status: 404 },
                },
              ],
            }),
            { headers: { "content-type": "application/json" }, status: 200 },
          );
        }
        return new Response(JSON.stringify({}), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      };

      const client = createEngineClient(
        createDirectEngineTransport(host, {
          closeHostOnClose: true,
          syncNetwork: { fetchImpl },
        }),
      );
      try {
        client.onSyncStatus((s) => statuses.push(s));
        await client.dispatch({ method: "migrateSchema" });

        // 1) Local root bootstrap idempotency.
        const b1 = await client.dispatch({
          containerId: "ctr-root-w6b",
          method: "bootstrapLocalRootContainer",
          organizationId: "org-w6b",
        });
        expect(b1.kind).toBe("localRootBootstrapped");
        if (b1.kind === "localRootBootstrapped") {
          expect(b1.result).toEqual({
            containerId: "ctr-root-w6b",
            created: true,
          });
        }
        const b2 = await client.dispatch({
          containerId: "ctr-root-w6b",
          method: "bootstrapLocalRootContainer",
          organizationId: "org-w6b",
        });
        if (b2.kind === "localRootBootstrapped") {
          expect(b2.result.created).toBe(false);
        }

        // 2) Database characteristics & local orgs.
        const chars = await client.dispatch({
          method: "getDatabaseCharacteristics",
        });
        expect(chars.kind).toBe("databaseCharacteristics");
        if (chars.kind === "databaseCharacteristics") {
          expect(chars.characteristics.tableCount).toBeGreaterThan(10);
          expect(
            chars.characteristics.tables.some((t) =>
              t.name.startsWith("sqlite_"),
            ),
          ).toBe(false);
        }

        const localOrgs = await client.dispatch({
          method: "listLocalOrganizations",
        });
        expect(localOrgs.kind).toBe("localOrganizations");
        if (localOrgs.kind === "localOrganizations") {
          expect(
            localOrgs.organizations.some((o) => o.organizationId === "org-w6b"),
          ).toBe(true);
        }

        // 3) Save document + enriched listAllDocuments / loadDocumentSummary / searchDocumentsDetailed.
        await client.dispatch({
          method: "saveDocument",
          params: {
            containerId: "ctr-root-w6b",
            documentId: "srv-doc-1",
            documentKind: "note",
            fields: { title: "Engine Query Spec" },
            icon: "book",
            localId: "doc-w6b-1",
            organizationId: "org-w6b",
            text: "End-to-end Rust engine exposure",
          },
        });
        const summary = await client.dispatch({
          localId: "doc-w6b-1",
          method: "loadDocumentSummary",
        });
        expect(summary.kind).toBe("documentSummary");
        if (summary.kind === "documentSummary") {
          expect(summary.document?.containerId).toBe("ctr-root-w6b");
          expect(summary.document?.icon).toBe("book");
        }
        const listed = await client.dispatch({
          method: "listAllDocuments",
          options: { documentKind: "note", limit: 10 },
        });
        expect(listed.kind).toBe("allDocuments");
        if (listed.kind === "allDocuments") {
          expect(listed.result.totalCount).toBe(1);
        }
        const searched = await client.dispatch({
          method: "searchDocumentsDetailed",
          options: { query: "exposure" },
        });
        expect(searched.kind).toBe("searchDocumentsDetailed");
        if (searched.kind === "searchDocumentsDetailed") {
          expect(searched.result.localIds).toEqual(["doc-w6b-1"]);
          expect(searched.result.totalCount).toBe(1);
        }

        // 4) Pending writes, calendar sources, thumbnails, contact candidates.
        const pending = await client.dispatch({ method: "listPendingWrites" });
        expect(pending.kind).toBe("pendingWrites");
        if (pending.kind === "pendingWrites") {
          expect(pending.result.queuedUpdates.length).toBeGreaterThanOrEqual(1);
        }
        const calSources = await client.dispatch({
          method: "listCalendarSources",
        });
        expect(calSources.kind).toBe("calendarSources");

        const recThumb = await client.dispatch({
          method: "recordBlobThumbnail",
          mimeType: "image/webp",
          status: "ready",
          storageKey: "blob-w6b-1",
        });
        expect(recThumb.kind).toBe("blobThumbnail");
        const gotThumb = await client.dispatch({
          method: "getBlobThumbnail",
          storageKey: "blob-w6b-1",
        });
        if (gotThumb.kind === "blobThumbnail") {
          expect(gotThumb.thumbnail?.mimeType).toBe("image/webp");
        }
        const delThumb = await client.dispatch({
          method: "deleteBlobThumbnail",
          storageKey: "blob-w6b-1",
        });
        if (delThumb.kind === "blobThumbnailDeleted") {
          expect(delThumb.deleted).toBe(true);
        }

        // 5) Sync init + newly exposed sync commands + remoteOrgWorkflow listUserOrganizations.
        await client.dispatch({
          config: {
            apiOrigin: "https://api.example",
            deviceId: "dev-w6b",
            userId: "u-w6b",
          },
          initialCrawl: false,
          method: "syncStart",
          session: {
            issuedAtMs: Date.now(),
            loginWsTicket: { issuedAtMs: Date.now(), ticket: "ws-w6b" },
            token: "tok-w6b",
            userId: "u-w6b",
          },
        });
        await waitFor(() =>
          statuses.findLast((s) => s.pendingHttpRequestId === null),
        );
        await client.dispatch({
          containerIds: ["srv-ctr-1"],
          method: "syncQueryContainerProjections",
        });
        const projections = await waitFor(() =>
          statuses.find(
            (s) =>
              s.lastWorkflowResult?.kind === "containerProjectionsQuery" &&
              s.pendingHttpRequestId === null,
          ),
        );
        expect(projections.lastWorkflowResult?.ok).toBe(true);
        expect(
          seenUrls.some((u) =>
            u.endsWith("/containers/writer-projections/query"),
          ),
        ).toBe(true);

        await client.dispatch({
          input: { operation: "listUserOrganizations" },
          method: "remoteOrgWorkflow",
        });
        const orgWf = await waitFor(() =>
          statuses.find(
            (s) =>
              s.lastWorkflowResult?.kind === "remoteOrgWorkflow" &&
              s.lastWorkflowResult.operation === "listUserOrganizations" &&
              s.pendingHttpRequestId === null,
          ),
        );
        expect(orgWf.lastWorkflowResult?.ok).toBe(true);

        // 6) Invalid seed phrase refuses locally with zero HTTP requests.
        const callsBefore = seenUrls.length;
        const recRes = await client.dispatch({
          input: {
            claimToken: CLAIM_TOKEN,
            operation: "recoverWithSeedPhrase",
            seedPhrase: "invalid phrase",
          },
          method: "remoteAuthWorkflow",
        });
        expect(recRes.kind).toBe("syncStatus");
        if (recRes.kind === "syncStatus") {
          expect(recRes.status.lastWorkflowResult?.ok).toBe(true);
        }
        expect(seenUrls.length).toBe(callsBefore);
      } finally {
        await client.close();
      }
    });

    test("executes query and sync commands over RemoteEngineTransport", async () => {
      const nativeHost = openNativeMemoryEngine({
        blobEncryption: {
          key: new Uint8Array(32).fill(0x7c),
          namespace: "sdk-w6b-remote",
        },
        runtimePeerSeed: "sdk-w6b-remote-peer",
      });
      const remoteClient = createEngineClient(
        createRemoteEngineTransport(
          {
            async callRawProto(req) {
              return nativeHost.callRawProto(req);
            },
            close() {
              nativeHost.close();
            },
          },
          { closeChannelOnClose: true },
        ),
      );
      try {
        await remoteClient.dispatch({ method: "migrateSchema" });
        const boot = await remoteClient.dispatch({
          containerId: "root-rem",
          method: "bootstrapLocalRootContainer",
          organizationId: "org-rem",
        });
        expect(boot.kind).toBe("localRootBootstrapped");
        const chars = await remoteClient.dispatch({
          method: "getDatabaseCharacteristics",
        });
        expect(chars.kind).toBe("databaseCharacteristics");
        const notice = await remoteClient.dispatch({
          method: "dismissLocalSyncNotice",
          noticeId: "nonexistent",
        });
        expect(notice.kind).toBe("localSyncNoticeDismissed");
        if (notice.kind === "localSyncNoticeDismissed") {
          expect(notice.result.dismissed).toBe(false);
        }
      } finally {
        await remoteClient.close();
      }
    });
  },
);
