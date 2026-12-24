import { describe, expect, test } from "bun:test";
import { buildRemoteContainerMutationRequest } from "./engineProtoRemoteContainerMappers";
import {
  assertRemoteRoundTrips,
  BASE_CREDS,
  CONTAINER_ID,
  type ExpectedRemoteOutcome,
  GROUP_COMMIT,
  GROUP_ID,
  HEX64_A,
  openAuthedRemoteHost,
  USER_ID,
} from "./engineProtoRemoteContainerOrg.testUtils";
import type { EngineRemoteContainerMutationInput } from "./engineRemoteWorkflowTypes";
import { createAsyncEngineHost } from "./engineWasm";
import {
  RemoteContainerMutationOperation,
  RemoteShareRecipientKind,
} from "./generated/tearleads/engine/v1/remote_pb";
import { openNativeMemoryEngine } from "./native";

describe("Typed Protobuf RemoteContainerMutation mapper and round-trips", () => {
  test("preserves security-bearing fields, zeroizes secrets, and async host rejects on mapper errors", async () => {
    const shareBuilt = buildRemoteContainerMutationRequest({
      ...BASE_CREDS,
      containerId: CONTAINER_ID,
      operation: "share",
      projection: { containerId: CONTAINER_ID },
      readModelCursor: "cur-2",
      recipient: {
        accessLevel: "read",
        kind: "group",
        principalId: GROUP_ID,
      },
    });
    expect(shareBuilt.request.recipient).toEqual({
      accessLevel: "read",
      kind: RemoteShareRecipientKind.GROUP,
      subjectId: GROUP_ID,
    });
    expect(shareBuilt.request.operation).toBe(
      RemoteContainerMutationOperation.SHARE,
    );
    expect(shareBuilt.request.readModelCursor).toBe("cur-2");
    expect(shareBuilt.secrets).toHaveLength(2);

    expect(() =>
      buildRemoteContainerMutationRequest({
        ...BASE_CREDS,
        containerId: CONTAINER_ID,
        knownKeks: { "ep-bad": "!!!not-base64!!!" },
        operation: "share",
        projection: {},
        recipient: {
          accessLevel: "read",
          kind: "group",
          principalId: GROUP_ID,
        },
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
        ...BASE_CREDS,
        containerId: CONTAINER_ID,
        knownKeks: { "ep-bad": "!!!invalid!!!" },
        operation: "share",
        projection: {},
        recipient: {
          accessLevel: "read",
          kind: "group",
          principalId: GROUP_ID,
        },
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
            author: BASE_CREDS.author,
            containerId: CONTAINER_ID,
            operation: "share",
            recipient: { accessLevel: "read", kind: "user", userId: USER_ID },
          },
          {
            kind: "http",
            method: "GET",
            path: `/auth/user-identity/${USER_ID}`,
          },
        ],
        [
          {
            author: BASE_CREDS.author,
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
