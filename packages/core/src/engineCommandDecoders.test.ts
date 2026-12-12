import { describe, expect, test } from "bun:test";
import {
  decodeContacts,
  decodeEnrollment,
  decodeHistoryItems,
  decodeIncidents,
  decodeIntents,
  decodeNotices,
  decodeOrgReadModel,
  decodeOrgSyncPauses,
} from "./engineCommandDecoders";
import { createEngineWasmSyncMethods } from "./engineWasmSyncMethods";

function baseSyncStatus(lastWorkflowResult: unknown): Record<string, unknown> {
  return {
    authenticated: true,
    credentialsInstalled: false,
    effects: [],
    lastWorkflowResult,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "disconnected",
    treeReady: true,
  };
}

describe("engineWasmSyncDecoders workflow results", () => {
  test("decodes documentPullPage success and error variants", () => {
    const syncOk = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        kind: "documentPullPage",
        ok: true,
        requestId: 7,
        response: {
          acceptedOutgoingUpdateIds: ["u-1"],
          commitLsn: "0/16B3748",
          commitLsnTracked: true,
          contentKeyBundles: [],
          documentId: "doc-1",
          pullPage: {
            hasMore: true,
            nextCursor: "cur-2",
            throughUpdateCount: 3,
            throughUpdateId: "u-3",
          },
          updates: [{ id: "u-3" }],
        },
      }),
    );
    const okStatus = syncOk.syncStatus();
    expect(okStatus.lastWorkflowResult).toEqual({
      kind: "documentPullPage",
      ok: true,
      requestId: 7,
      response: {
        acceptedOutgoingUpdateIds: ["u-1"],
        commitLsn: "0/16B3748",
        commitLsnTracked: true,
        contentKeyBundles: [],
        documentId: "doc-1",
        pullPage: {
          hasMore: true,
          nextCursor: "cur-2",
          throughUpdateCount: 3,
          throughUpdateId: "u-3",
        },
        updates: [{ id: "u-3" }],
      },
    });

    const syncErr = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        error: "network failed",
        kind: "documentPullPage",
        ok: false,
        requestId: 8,
      }),
    );
    expect(syncErr.syncStatus().lastWorkflowResult).toEqual({
      error: "network failed",
      kind: "documentPullPage",
      ok: false,
      requestId: 8,
    });
  });

  test("decodes containerProjectionsQuery projection, failure, and error branches", () => {
    const syncOk = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        kind: "containerProjectionsQuery",
        ok: true,
        requestId: 11,
        results: [
          {
            containerId: "ctr-1",
            kind: "projection",
            metadataDocument: { documentId: "meta-1" },
            metadataDocumentFailure: null,
            projection: { organizationId: "org-1" },
          },
          {
            containerId: "ctr-2",
            kind: "projection",
            metadataDocument: null,
            metadataDocumentFailure: {
              code: "forbidden",
              error: "denied",
              status: 403,
            },
            projection: { organizationId: "org-1" },
          },
          {
            containerId: "ctr-3",
            failure: { code: "not_found", error: "missing", status: 404 },
            kind: "failure",
          },
        ],
      }),
    );
    const decoded = syncOk.syncStatus().lastWorkflowResult;
    expect(decoded).toMatchObject({
      kind: "containerProjectionsQuery",
      ok: true,
      requestId: 11,
    });
    if (decoded?.kind === "containerProjectionsQuery" && decoded.ok) {
      expect(decoded.results).toHaveLength(3);
      expect(decoded.results[0]).toMatchObject({ kind: "projection" });
      expect(decoded.results[1]).toMatchObject({
        metadataDocumentFailure: { code: "forbidden", status: 403 },
      });
      expect(decoded.results[2]).toEqual({
        containerId: "ctr-3",
        failure: { code: "not_found", error: "missing", status: 404 },
        kind: "failure",
      });
    }

    const badItem = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        kind: "containerProjectionsQuery",
        ok: true,
        requestId: 12,
        results: [{ containerId: "ctr-1", kind: "bogus" }],
      }),
    );
    expect(() => badItem.syncStatus()).toThrow(/projectionItem kind/);

    const errQuery = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        error: "org paused",
        kind: "containerProjectionsQuery",
        ok: false,
        requestId: 13,
      }),
    );
    expect(errQuery.syncStatus().lastWorkflowResult).toEqual({
      error: "org paused",
      kind: "containerProjectionsQuery",
      ok: false,
      requestId: 13,
    });
  });

  test("decodes documentAttachmentsList, purgeProofFetch errors, and rejects unknown kinds", () => {
    const attOk = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        attachments: [{ bindingId: "b-1", blobId: "blob-1" }],
        documentId: "doc-9",
        kind: "documentAttachmentsList",
        ok: true,
        requestId: 14,
      }),
    );
    expect(attOk.syncStatus().lastWorkflowResult).toEqual({
      attachments: [{ bindingId: "b-1", blobId: "blob-1" }],
      documentId: "doc-9",
      kind: "documentAttachmentsList",
      ok: true,
      requestId: 14,
    });

    const attErr = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        documentId: "doc-9",
        error: "timeout",
        kind: "documentAttachmentsList",
        ok: false,
        requestId: 15,
      }),
    );
    expect(attErr.syncStatus().lastWorkflowResult).toEqual({
      documentId: "doc-9",
      error: "timeout",
      kind: "documentAttachmentsList",
      ok: false,
      requestId: 15,
    });

    const purgeErr = createEngineWasmSyncMethods(() =>
      baseSyncStatus({
        documentId: "doc-9",
        error: "404",
        kind: "purgeProofFetch",
        ok: false,
        requestId: 16,
      }),
    );
    expect(purgeErr.syncStatus().lastWorkflowResult).toEqual({
      documentId: "doc-9",
      error: "404",
      kind: "purgeProofFetch",
      ok: false,
      requestId: 16,
    });

    const unknown = createEngineWasmSyncMethods(() =>
      baseSyncStatus({ kind: "futureKind", ok: true, requestId: 17 }),
    );
    expect(() => unknown.syncStatus()).toThrow(/Unknown engine-wasm workflow/);
  });
});

describe("engineCommandDecoders org, intent, history, and contact decoders", () => {
  test("decodes full org read model lanes and rejects malformed fields", () => {
    const model = decodeOrgReadModel({
      appliedCursor: "cur-1",
      dataUsage: {
        blobByteLength: 100,
        blobCount: 2,
        categoryBreakdownJson: "{}",
        documentByteLength: 200,
        documentCount: 4,
        documentUpdateCount: 8,
        projectionVersion: 1,
        refreshedAt: "2026-04-01T00:00:00Z",
        totalByteLength: 300,
      },
      directoryUsers: [
        {
          encapsulationKeyFingerprint: "fp-enc",
          isPersonalOrganizationOwner: true,
          joinedAt: "2026-04-01T00:00:00Z",
          profileDocumentId: "doc-prof",
          signingKeyFingerprint: "fp-sign",
          sortOrder: 0,
          status: "active",
          twoFactorRequired: false,
          updatedAt: "2026-04-01T00:00:00Z",
          userId: "u-1",
        },
      ],
      grants: [
        {
          accessLevel: "admin",
          containerId: "ctr-1",
          depth: 0,
          isBuiltin: true,
          parentId: null,
          signingKeyFingerprint: "fp-sign",
          subjectId: "u-1",
          subjectType: "user",
          updatedAt: "2026-04-01T00:00:00Z",
        },
      ],
      groupMembers: [
        {
          groupId: "g-1",
          role: "admin",
          sortOrder: 0,
          stateHash: "h-m",
          userId: "u-1",
        },
      ],
      groups: [
        {
          groupId: "g-1",
          isBuiltin: true,
          keyEpoch: 1,
          memberCount: 1,
          membersStateHash: "h-ms",
          name: "Members",
          sortOrder: 0,
          stateHash: "h-g",
          stateVersion: 1,
        },
      ],
      organizationId: "org-1",
      paused: false,
      state: {
        cursor: "cur-1",
        memberGroupId: "g-1",
        memberGroupStateHash: "h-ms",
        organizationId: "org-1",
        organizationKeyEpoch: 1,
        organizationKeyFingerprint: "fp-org",
        organizationMemberCount: 1,
        organizationStateHash: "h-o",
        organizationStateVersion: 2,
        profileDocumentId: null,
        updatedAt: "2026-04-01T00:00:00Z",
      },
    });
    expect(model.state?.organizationStateVersion).toBe(2);
    expect(model.dataUsage?.totalByteLength).toBe(300);
    expect(model.directoryUsers[0]?.userId).toBe("u-1");
    expect(model.groups[0]?.name).toBe("Members");
    expect(model.groupMembers[0]?.role).toBe("admin");
    expect(model.grants[0]?.accessLevel).toBe("admin");

    expect(() =>
      decodeOrgSyncPauses({
        pausedOrganizationIds: ["org-1"],
        resumeResets: { "org-1": 123 },
      }),
    ).toThrow(/expected string/);
  });

  test("decodes intents, notices, incidents, enrollments, history, and contacts", () => {
    expect(
      decodeIntents({
        intents: [
          {
            createdAt: "2026-04-01T00:00:00Z",
            failureCode: null,
            holdKind: null,
            holdSince: null,
            id: "i-1",
            intentType: "document.move",
            lane: "document.placement",
            lastError: null,
            localId: "d-1",
            sourceContainerId: "c-1",
            subjectId: "s-1",
            syncStatus: "pending",
            targetContainerId: "c-2",
            updatedAt: "2026-04-01T00:00:00Z",
          },
        ],
      })[0]?.lane,
    ).toBe("document.placement");

    expect(
      decodeNotices({
        notices: [
          {
            createdAt: "2026-04-01T00:00:00Z",
            id: "n-1",
            kind: "reverted",
            message: "msg",
            objectId: "o-1",
            organizationId: "org-1",
            refusalCode: "forbidden",
          },
        ],
      })[0]?.refusalCode,
    ).toBe("forbidden");

    expect(
      decodeIncidents({
        incidents: [
          {
            code: "pin_mismatch",
            detectedAt: "2026-04-01T00:00:00Z",
            evidenceHashesJson: "{}",
            id: "inc-1",
            lastDetectedAt: "2026-04-01T00:00:00Z",
            objectId: "u-1",
            objectKind: "user",
            occurrenceCount: 2,
            operation: "verify",
            organizationId: null,
            trustDomain: "https://api.example",
          },
        ],
      })[0]?.occurrenceCount,
    ).toBe(2);

    expect(decodeEnrollment({ enrollment: null })).toBeNull();
    expect(
      decodeEnrollment({
        enrollment: {
          chainStateHash: "abc",
          chainVersion: 3,
          deviceId: "dev-1",
          encapsulationPublicKey: "enc-pub",
          identityTrustDomain: "https://api.example",
          signingPublicKey: "sign-pub",
          status: "enrolled",
          updatedAt: "2026-04-01T00:00:00Z",
          userId: "u-1",
        },
      })?.chainVersion,
    ).toBe(3);

    expect(
      decodeHistoryItems({
        updates: [
          {
            createdAt: "2026-04-01T00:00:00Z",
            id: "h-1",
            origin: "local",
            rekeyCount: 0,
            status: "queued_local",
            updateData: "AQID",
            updateId: "u-1",
          },
        ],
      })[0]?.updateData,
    ).toBe("AQID");

    expect(
      decodeContacts({
        contacts: [
          {
            birthday: "",
            containerId: "c-1",
            documentId: null,
            encapsulationPublicKey: null,
            firstName: "Ada",
            isSelf: false,
            lastName: "Lovelace",
            localId: "loc-1",
            nickname: "",
            updatedAt: "2026-04-01T00:00:00Z",
            userId: null,
          },
        ],
      })[0]?.firstName,
    ).toBe("Ada");
  });
});
