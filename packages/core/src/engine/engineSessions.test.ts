import { describe, expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { openMemoryEngineWasmHost } from "../engine-wasm/engineWasm.testUtils";
import {
  createAsyncEngineHost,
  dirtyEngineSlicesForMethod,
} from "../engineWasm";
import {
  RpcRequestSchema,
  RpcResponseSchema,
} from "../generated/tearleads/core/v1/rpc_pb";
import { RunIndexBackfillBatchResponseSchema } from "../generated/tearleads/engine/v1/documents_pb";
import {
  CloseDocumentSessionRequestSchema,
  CloseDocumentSessionResponseSchema,
} from "../generated/tearleads/engine/v1/sessions_pb";
import {
  SyncInstallCredentialsRequestSchema,
  SyncInstallCredentialsResponseSchema,
} from "../generated/tearleads/engine/v1/sync_pb";
import {
  RealtimeState,
  SessionStanding,
  SyncLifecycle,
} from "../generated/tearleads/engine/v1/sync_types_pb";

describe("engine-wasm interactive sessions, history/blame, and backfill", () => {
  test("open, edit, inspect history/blame, backfill, and close over live WASM", async () => {
    let fakeNowMs = 1_775_044_800_000;
    const { close, db, host } = await openMemoryEngineWasmHost({
      nowMs: () => fakeNowMs,
      runtimePeerSeed: "ts-test-seed",
    });

    try {
      host.migrateSchema();
      host.upsertContainer({
        displayName: "Projects",
        effectiveAccessLevel: "admin",
        id: "c-proj",
        organizationId: "org-1",
      });

      const opened = host.openDocumentSession({
        containerId: "c-proj",
        createIfMissing: true,
        documentKind: "note",
        initialSeedTag: "ts-seed-v1",
        initialText: "Initial note body",
        localId: "doc-ts-1",
        organizationId: "org-1",
        userId: "user-1",
      });
      expect(opened.title).toBe("Initial note body");
      expect(opened.canWrite).toBe(true);
      expect(opened.hasPendingLocalWrites).toBe(true);

      // Advance host clock beyond Loro's 1s change merge interval so the edit forms a distinct stop.
      fakeNowMs += 5_000;
      const staged = host.applyDocumentSessionEdit({
        commitMode: "stageOnly",
        edit: {
          deleteLen: 4,
          encoding: "utf16",
          insert: "draft",
          kind: "spliceText",
          pos: 13,
        },
        localId: "doc-ts-1",
      });
      expect(staged.text).toBe("Initial note draft");
      expect(staged.unsavedLocalEdits).toBe(true);

      const flushed = host.applyDocumentSessionEdit({
        action: "flush",
        localId: "doc-ts-1",
      });
      expect(flushed.unsavedLocalEdits).toBe(false);
      expect(flushed.queuedUpdateId).not.toBeNull();

      const hist0 = host.inspectDocumentHistory({
        includeFoundingUpdate: true,
        localId: "doc-ts-1",
      });
      expect(hist0.stopCount).toBeGreaterThanOrEqual(2);
      expect(hist0.foundingUpdate?.seedTag).toBe("ts-seed-v1");
      const peerId = hist0.stops[0]?.peerId;
      expect(peerId).toBeDefined();
      if (peerId) {
        db.exec(
          `INSERT INTO "document_verified_attribution" (
             app_kind, local_id, peer_id, start_counter, end_counter,
             update_id, receive_order, writer_user_id, writer_device_id,
             writer_key_fingerprint, authority_kind, signed_at, server_created_at
           ) VALUES (
             'documents', 'doc-ts-1', '${peerId}', 0, 1000,
             'upd-1', 1, 'user-1', 'dev-1',
             'fp-u1', 'direct', '2026-04-10T00:00:00.000Z', '2026-04-10T00:00:01.000Z'
           )`,
        );
      }

      const ledger = host.listDocumentAttribution({ localId: "doc-ts-1" });
      expect(ledger.spans).toHaveLength(1);
      expect(ledger.contributors[0]?.writerUserId).toBe("user-1");
      if (peerId) {
        expect(ledger.peerWriters[peerId]?.writerUserId).toBe("user-1");
      }
      const sessionSlice = host.getSliceSnapshot("document-session", {
        localId: "doc-ts-1",
      });
      expect(sessionSlice.state.attributionSpans).toHaveLength(1);
      if (peerId) {
        expect(sessionSlice.state.peerWriters[peerId]?.writerUserId).toBe(
          "user-1",
        );
      }
      const historySlice = host.getSliceSnapshot("document-history", {
        localId: "doc-ts-1",
      });
      expect(historySlice.state.attributionSpans).toHaveLength(1);

      const histFull = host.inspectDocumentHistory({
        includeBlame: true,
        includeDiff: true,
        localId: "doc-ts-1",
        stopIndex: hist0.stopCount - 1,
      });
      expect(histFull.view?.text).toBe("Initial note draft");
      expect(histFull.blame?.textBlame?.writers[0]?.writerUserId).toBe(
        "user-1",
      );

      db.exec('DELETE FROM "document_search_content"');
      const probe = host.runIndexBackfillBatch({ readOnly: true });
      expect(probe.done).toBe(false);
      expect(probe.remainingDocuments).toBe(1);

      const ran = host.runIndexBackfillBatch({ batchLimit: 5 });
      expect(ran.processedDocuments).toBe(1);
      expect(ran.done).toBe(true);
      expect(
        dirtyEngineSlicesForMethod("runIndexBackfillBatch", probe),
      ).toEqual([]);
      expect(dirtyEngineSlicesForMethod("runIndexBackfillBatch", ran)).toEqual([
        "explorer",
        "calendar",
        "system-monitor",
      ]);
      expect(host.searchDocuments("draft")).toEqual(["doc-ts-1"]);

      const closedFirst = host.closeDocumentSession("doc-ts-1");
      expect(closedFirst).toEqual({
        closed: true,
        discardedUnsavedEdits: false,
        localId: "doc-ts-1",
      });
      expect(host.closeDocumentSession("doc-ts-1")).toEqual({
        closed: false,
        discardedUnsavedEdits: false,
        localId: "doc-ts-1",
      });
    } finally {
      close();
    }
  });

  test("async host forwards session and backfill methods cleanly", async () => {
    const methods: string[] = [];
    const wrapOk = (payload: Uint8Array) =>
      toBinary(
        RpcResponseSchema,
        create(RpcResponseSchema, {
          result: { case: "payload", value: payload },
        }),
      );
    const asyncHost = createAsyncEngineHost(
      {
        async dispatch(reqBytes) {
          const req = fromBinary(RpcRequestSchema, reqBytes);
          const name = req.method.split("/").at(-1) ?? req.method;
          methods.push(name);
          if (name === "CloseDocumentSession") {
            const parsed = fromBinary(
              CloseDocumentSessionRequestSchema,
              req.payload,
            );
            return wrapOk(
              toBinary(
                CloseDocumentSessionResponseSchema,
                create(CloseDocumentSessionResponseSchema, {
                  closed: true,
                  discardedUnsavedEdits: parsed.discardUnsaved,
                  localId: parsed.localId,
                }),
              ),
            );
          }
          if (name === "RunIndexBackfillBatch") {
            return wrapOk(
              toBinary(
                RunIndexBackfillBatchResponseSchema,
                create(RunIndexBackfillBatchResponseSchema, {
                  done: true,
                  failedDocuments: 0n,
                  processedContainers: 0n,
                  processedDocuments: 2n,
                  prunedContainerOrphans: 0n,
                  prunedDocumentOrphans: 0n,
                  remainingContainers: 0n,
                  remainingDocuments: 0n,
                }),
              ),
            );
          }
          throw new Error(`unexpected RPC ${req.method}`);
        },
      },
      "async-seed",
    );

    const closeRes = await asyncHost.closeDocumentSession("doc-a", {
      discardUnsaved: true,
    });
    expect(closeRes).toEqual({
      closed: true,
      discardedUnsavedEdits: true,
      localId: "doc-a",
    });
    const bfRes = await asyncHost.runIndexBackfillBatch({ batchLimit: 4 });
    expect(bfRes.processedDocuments).toBe(2);
    expect(bfRes.done).toBe(true);
    expect(methods).toEqual(["CloseDocumentSession", "RunIndexBackfillBatch"]);
  });

  test("dirtyEngineSlicesForMethod matches Rust gating for sessions and backfill", () => {
    expect(dirtyEngineSlicesForMethod("openDocumentSession")).toEqual([]);
    expect(
      dirtyEngineSlicesForMethod("openDocumentSession", { created: true }),
    ).toContain("explorer");
    expect(
      dirtyEngineSlicesForMethod("applyDocumentSessionEdit", {
        overtaken: true,
        persisted: false,
      }),
    ).toEqual([]);
    expect(
      dirtyEngineSlicesForMethod("applyDocumentSessionEdit", {
        persisted: false,
      }),
    ).toEqual(["document-session"]);
    expect(
      dirtyEngineSlicesForMethod("applyDocumentSessionEdit", {
        documentKind: "contact",
        persisted: true,
      }),
    ).toContain("contacts");
    expect(dirtyEngineSlicesForMethod("applyDocumentSessionEdit")).toContain(
      "explorer",
    );
    expect(dirtyEngineSlicesForMethod("runIndexBackfillBatch")).toEqual([]);
    expect(
      dirtyEngineSlicesForMethod("runIndexBackfillBatch", {
        processedDocuments: 1,
      }),
    ).toEqual(["explorer", "calendar", "system-monitor"]);
    expect(
      dirtyEngineSlicesForMethod("runIndexBackfillBatch", {
        backfillChanged: true,
      }),
    ).toEqual(["explorer", "calendar", "system-monitor"]);
    const syncCredentialSlices = [
      "runtime",
      "sync-queues",
      "system-monitor",
      "document-session",
      "document-history",
    ];
    expect(dirtyEngineSlicesForMethod("syncInstallCredentials")).toEqual(
      syncCredentialSlices,
    );
    expect(dirtyEngineSlicesForMethod("syncLogout")).toEqual(
      syncCredentialSlices,
    );
    expect(dirtyEngineSlicesForMethod("syncSetSession")).toEqual(
      syncCredentialSlices,
    );
    expect(dirtyEngineSlicesForMethod("syncStart")).toEqual(
      syncCredentialSlices,
    );
  });

  test("syncInstallCredentials sets credentialsInstalled, defaults runtimePeerSeed, and clears on logout", async () => {
    const { close, host } = await openMemoryEngineWasmHost({
      runtimePeerSeed: "ts-creds-seed",
    });
    const fakePubB64 = Buffer.from(new Uint8Array(2592).fill(1)).toString(
      "base64",
    );
    const fakeSecB64 = Buffer.from(new Uint8Array(4896).fill(2)).toString(
      "base64",
    );
    const badLenPubB64 = Buffer.from(new Uint8Array(32).fill(1)).toString(
      "base64",
    );
    try {
      host.migrateSchema();
      const initStatus = host.syncInit({
        apiOrigin: "https://api.example",
        deviceId: "dev-creds-1",
        userId: "user-creds-1",
      });
      expect(initStatus.credentialsInstalled).toBe(false);

      expect(() =>
        host.syncInstallCredentials({
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-creds-1",
            signerPublicKeyBase64: fakePubB64,
            signerSecretKeyBase64: fakeSecB64,
            signerUserId: "wrong-user",
          },
        }),
      ).toThrow(/invalid_params/);

      expect(() =>
        host.syncInstallCredentials({
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-creds-1",
            signerPublicKeyBase64: badLenPubB64,
            signerSecretKeyBase64: fakeSecB64,
            signerUserId: "user-creds-1",
          },
        }),
      ).toThrow(/invalid_params/);

      const installed = host.syncInstallCredentials({
        author: {
          organizationId: "org-1",
          signerDeviceId: "dev-creds-1",
          signerPublicKeyBase64: fakePubB64,
          signerSecretKeyBase64: fakeSecB64,
          signerUserId: "user-creds-1",
        },
      });
      expect(installed.credentialsInstalled).toBe(true);
      expect(host.syncStatus().credentialsInstalled).toBe(true);

      const loggedOut = host.syncLogout();
      expect(loggedOut.credentialsInstalled).toBe(false);
    } finally {
      close();
    }

    const seenSeeds: string[] = [];
    const asyncHost = createAsyncEngineHost(
      {
        async dispatch(reqBytes) {
          const req = fromBinary(RpcRequestSchema, reqBytes);
          const decoded = fromBinary(
            SyncInstallCredentialsRequestSchema,
            req.payload,
          );
          seenSeeds.push(decoded.runtimePeerSeed);
          return toBinary(
            RpcResponseSchema,
            create(RpcResponseSchema, {
              result: {
                case: "payload",
                value: toBinary(
                  SyncInstallCredentialsResponseSchema,
                  create(SyncInstallCredentialsResponseSchema, {
                    status: {
                      authenticated: true,
                      credentialsInstalled: true,
                      lifecycle: SyncLifecycle.ACTIVE,
                      realtimeState: RealtimeState.DISCONNECTED,
                      sessionStanding: SessionStanding.USABLE,
                      treeReady: false,
                    },
                  }),
                ),
              },
            }),
          );
        },
      },
      "async-creds-seed",
    );
    const author = {
      organizationId: "org-1",
      signerDeviceId: "dev-1",
      signerPublicKeyBase64: fakePubB64,
      signerSecretKeyBase64: fakeSecB64,
      signerUserId: "u-1",
    };
    const st1 = await asyncHost.syncInstallCredentials({ author });
    expect(st1.credentialsInstalled).toBe(true);
    expect(seenSeeds[0]).toBe("async-creds-seed");

    await asyncHost.syncInstallCredentials({
      author,
      runtimePeerSeed: "explicit-override-seed",
    });
    expect(seenSeeds[1]).toBe("explicit-override-seed");
  });
});
