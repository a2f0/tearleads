import { describe, expect, test } from "bun:test";
import { buildRemoteContainerMutationRequest } from "./engineProtoRemoteContainerMappers";
import {
  AUTHOR,
  assertRemoteRoundTrips,
  CONTAINER_ID,
  type ExpectedRemoteOutcome,
  GROUP_COMMIT,
  HEX64_A,
  openAuthedRemoteHost,
  USER_ID,
} from "./engineProtoRemoteContainerOrg.testUtils";
import type { EngineRemoteContainerMutationInput } from "./engineRemoteWorkflowTypes";
import { createAsyncEngineHost } from "./engineWasm";
import { RemoteContainerMutationOperation } from "./generated/tearleads/engine/v1/remote_pb";
import { openNativeMemoryEngine } from "./native";

describe("Typed Protobuf RemoteContainerMutation mapper and round-trips", () => {
  test("preserves security-bearing fields, zeroizes secrets, and async host rejects on mapper errors", async () => {
    const shareBuilt = buildRemoteContainerMutationRequest({
      accessLevel: "read",
      author: AUTHOR,
      containerId: CONTAINER_ID,
      operation: "share",
      subjectId: USER_ID,
    });
    expect(shareBuilt.request.accessLevel).toBe("read");
    expect(shareBuilt.request.containerId).toBe(CONTAINER_ID);
    expect(shareBuilt.request.subjectId).toBe(USER_ID);
    expect(shareBuilt.request.operation).toBe(
      RemoteContainerMutationOperation.SHARE,
    );
    expect(shareBuilt.secrets).toHaveLength(1);

    expect(() =>
      buildRemoteContainerMutationRequest({
        accessLevel: "read",
        author: { ...AUTHOR, signerSecretKeyBase64: "!!!not-base64!!!" },
        containerId: CONTAINER_ID,
        operation: "share",
        subjectId: USER_ID,
      }),
    ).toThrow(/canonical base64/i);

    const host = openNativeMemoryEngine();
    try {
      const asyncHost = createAsyncEngineHost({
        async dispatch(reqBytes: Uint8Array) {
          return host.callRawProto(reqBytes);
        },
      });
      const badOrgPromise = asyncHost.remoteOrgWorkflow({
        operation: "policyJournalRecover",
        scope: GROUP_COMMIT.scope,
        signingPublicKeyBase64: "!!!invalid!!!",
      });
      expect(badOrgPromise).toBeInstanceOf(Promise);
      await expect(badOrgPromise).rejects.toThrow(/canonical base64/i);

      const badCmPromise = asyncHost.remoteContainerMutation({
        accessLevel: "read",
        author: { ...AUTHOR, signerSecretKeyBase64: "!!!invalid!!!" },
        containerId: CONTAINER_ID,
        operation: "share",
        subjectId: USER_ID,
      });
      expect(badCmPromise).toBeInstanceOf(Promise);
      await expect(badCmPromise).rejects.toThrow(/canonical base64/i);
    } finally {
      host.close();
    }
  });

  test("all 4 RemoteContainerMutation operations emit expected HTTP requests or decoded outcomes", () => {
    const host = openAuthedRemoteHost();
    try {
      const cases: ReadonlyArray<
        readonly [EngineRemoteContainerMutationInput, ExpectedRemoteOutcome]
      > = [
        [
          {
            accessLevel: "read",
            author: AUTHOR,
            containerId: CONTAINER_ID,
            operation: "share",
            subjectId: USER_ID,
          },
          {
            kind: "http",
            method: "GET",
            path: `/auth/user-identity/${USER_ID}`,
          },
        ],
        [
          {
            author: AUTHOR,
            containerId: CONTAINER_ID,
            operation: "revoke",
            subjectId: USER_ID,
          },
          {
            bodyMatch: { containerIds: [CONTAINER_ID] },
            kind: "http",
            method: "POST",
            path: "/containers/writer-projections/query",
          },
        ],
        [
          { containerId: CONTAINER_ID, operation: "readFolderAccess" },
          {
            bodyMatch: { containerIds: [CONTAINER_ID] },
            kind: "http",
            method: "POST",
            path: "/containers/writer-projections/query",
          },
        ],
        [
          { documentId: CONTAINER_ID, operation: "readDocumentAccess" },
          {
            bodyMatch: { documentIds: [CONTAINER_ID] },
            kind: "http",
            method: "POST",
            path: "/documents/writer-projections/query",
          },
        ],
        [
          {
            documentId: CONTAINER_ID,
            localId: "loc-1",
            operation: "verifyDocumentHistory",
          },
          {
            bodyMatch: { documentIds: [CONTAINER_ID] },
            kind: "http",
            method: "POST",
            path: "/documents/writer-projections/query",
          },
        ],
        [
          {
            documentId: CONTAINER_ID,
            operation: "exportDocumentProvenance",
          },
          {
            bodyMatch: { documentIds: [CONTAINER_ID] },
            kind: "http",
            method: "POST",
            path: "/documents/writer-projections/query",
          },
        ],
        [
          {
            attachments: [
              {
                byteLength: 16,
                contentSha256: HEX64_A,
                mimeType: "text/plain",
                name: "a.txt",
                slotId: "s-1",
              },
            ],
            documentId: CONTAINER_ID,
            localId: "loc-1",
            operation: "recoverDetachedAttachments",
          },
          {
            bodyMatch: { documentIds: [CONTAINER_ID] },
            kind: "http",
            method: "POST",
            path: "/documents/writer-projections/query",
          },
        ],
      ];

      assertRemoteRoundTrips(host, "remoteContainerMutation", cases, (input) =>
        host.remoteContainerMutation(input),
      );
    } finally {
      host.close();
    }
  });
});
