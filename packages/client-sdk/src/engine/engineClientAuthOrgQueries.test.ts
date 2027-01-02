import { describe, expect, test } from "bun:test";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { waitFor } from "../sqlite/engine-worker/tests/coLocatedEngine.testUtils";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
  type EngineWasmSyncStatus,
} from ".";
import { answerOf, recordedFetch } from "./engineClient.testUtils";

const hasNative = isNativeLibraryAvailable();
const CLAIM_TOKEN = "claim-nonce-sdk-auth-org-0123456789abc";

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
      const { fetchImpl, urls: seenUrls } = recordedFetch((url) => {
        if (url.endsWith("/organization-memberships")) {
          return {
            memberships: [
              {
                isPersonalOrganizationOwner: true,
                leaveRequestedAt: null,
                organizationId: "org-w6b",
                syncPaused: false,
              },
            ],
            revision: "rev-w6b",
          };
        }
        return url.endsWith("/auth/sessions") ? { sessions: [] } : {};
      });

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
        const b1 = await answerOf("localRootBootstrapped", client, {
          containerId: "ctr-root-w6b",
          method: "bootstrapLocalRootContainer",
          organizationId: "org-w6b",
        });
        expect(b1.result).toEqual({
          containerId: "ctr-root-w6b",
          created: true,
        });
        const b2 = await answerOf("localRootBootstrapped", client, {
          containerId: "ctr-root-w6b",
          method: "bootstrapLocalRootContainer",
          organizationId: "org-w6b",
        });
        expect(b2.result.created).toBe(false);

        // 2) Database characteristics & local orgs.
        const chars = await answerOf("databaseCharacteristics", client, {
          method: "getDatabaseCharacteristics",
        });
        expect(chars.characteristics.tableCount).toBeGreaterThan(10);
        expect(
          chars.characteristics.tables.some((t) =>
            t.name.startsWith("sqlite_"),
          ),
        ).toBe(false);

        const localOrgs = await answerOf("localOrganizations", client, {
          method: "listLocalOrganizations",
        });
        expect(
          localOrgs.organizations.some((o) => o.organizationId === "org-w6b"),
        ).toBe(true);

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
        const summary = await answerOf("documentSummary", client, {
          localId: "doc-w6b-1",
          method: "loadDocumentSummary",
        });
        expect(summary.document?.containerId).toBe("ctr-root-w6b");
        expect(summary.document?.icon).toBe("book");
        const listed = await answerOf("allDocuments", client, {
          method: "listAllDocuments",
          options: { documentKind: "note", limit: 10 },
        });
        expect(listed.result.totalCount).toBe(1);
        const searched = await answerOf("searchDocumentsDetailed", client, {
          method: "searchDocumentsDetailed",
          options: { query: "exposure" },
        });
        expect(searched.result.localIds).toEqual(["doc-w6b-1"]);
        expect(searched.result.totalCount).toBe(1);

        // 4) Pending writes, calendar sources, thumbnails, contact candidates.
        const pending = await answerOf("pendingWrites", client, {
          method: "listPendingWrites",
        });
        expect(pending.result.items.length).toBeGreaterThanOrEqual(1);
        const docState = await answerOf("documentSyncState", client, {
          localId: "doc-w6b-1",
          method: "loadDocumentSyncState",
        });
        expect(docState.state.pendingUpdateCount).toBeGreaterThanOrEqual(1);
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
        const gotThumb = await answerOf("blobThumbnail", client, {
          method: "getBlobThumbnail",
          storageKey: "blob-w6b-1",
        });
        expect(gotThumb.thumbnail?.mimeType).toBe("image/webp");
        const delThumb = await answerOf("blobThumbnailDeleted", client, {
          method: "deleteBlobThumbnail",
          storageKey: "blob-w6b-1",
        });
        expect(delThumb.deleted).toBe(true);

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
        for (const read of [
          {
            input: { operation: "listSessions" },
            method: "remoteAuthWorkflow",
          },
          {
            input: { operation: "listUserOrganizations" },
            method: "remoteOrgWorkflow",
          },
        ] as const) {
          await client.dispatch(read);
          const ended = await waitFor(() =>
            statuses.find(
              (s) =>
                s.lastWorkflowResult?.kind === read.method &&
                s.lastWorkflowResult.operation === read.input.operation &&
                s.pendingHttpRequestId === null,
            ),
          );
          expect(ended.lastWorkflowResult?.ok).toBe(true);
        }
        expect(seenUrls.some((u) => u.endsWith("/auth/sessions"))).toBe(true);

        // 6) Invalid seed phrase refuses locally with zero HTTP requests.
        const callsBefore = seenUrls.length;
        const recRes = await answerOf("syncStatus", client, {
          input: {
            claimToken: CLAIM_TOKEN,
            operation: "recoverWithSeedPhrase",
            seedPhrase: "invalid phrase",
          },
          method: "remoteAuthWorkflow",
        });
        expect(recRes.status.lastWorkflowResult?.ok).toBe(true);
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
        const notice = await answerOf(
          "localSyncNoticeDismissed",
          remoteClient,
          {
            method: "dismissLocalSyncNotice",
            noticeId: "nonexistent",
          },
        );
        expect(notice.result.dismissed).toBe(false);
      } finally {
        await remoteClient.close();
      }
    });
  },
);
