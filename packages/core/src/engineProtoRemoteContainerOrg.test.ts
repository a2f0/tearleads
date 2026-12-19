import { describe, expect, test } from "bun:test";
import { buildRemoteContainerMutationRequest } from "./engineProtoRemoteContainerMappers";
import {
  assertRemoteRoundTrips,
  BASE_CREDS,
  CLAIM,
  CONTAINER_ID,
  type ExpectedRemoteOutcome,
  GROUP_COMMIT,
  GROUP_ID,
  HEX64_A,
  ORG_ID,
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
    const moveBuilt = buildRemoteContainerMutationRequest({
      ...BASE_CREDS,
      adoptAppliedMove: true,
      claimToken: CLAIM,
      containerId: CONTAINER_ID,
      destinationParentId: ORG_ID,
      operation: "move",
    });
    expect(moveBuilt.request.operation).toBe(
      RemoteContainerMutationOperation.MOVE,
    );
    expect(moveBuilt.request.adoptAppliedMove).toBe(true);
    expect(moveBuilt.secrets).toHaveLength(2);

    const rekeyBuilt = buildRemoteContainerMutationRequest({
      ...BASE_CREDS,
      claimToken: CLAIM,
      keyringEntriesOverride: [],
      operation: "rekey",
      projection: { containerId: CONTAINER_ID },
    });
    expect(rekeyBuilt.request.hasKeyringEntriesOverride).toBe(true);
    expect(rekeyBuilt.request.keyringEntriesOverride).toEqual([]);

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
    expect(shareBuilt.request.readModelCursor).toBe("cur-2");

    expect(() =>
      buildRemoteContainerMutationRequest({
        ...BASE_CREDS,
        claimToken: CLAIM,
        knownKeks: { "ep-bad": "!!!not-base64!!!" },
        operation: "create",
        parentProjection: {},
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
        claimToken: CLAIM,
        knownKeks: { "ep-bad": "!!!invalid!!!" },
        operation: "create",
        parentProjection: {},
      });
      expect(badCmPromise).toBeInstanceOf(Promise);
      await expect(badCmPromise).rejects.toThrow(/canonical base64/i);
    } finally {
      host.close();
    }
  });

  test("all 7 RemoteContainerMutation operations emit expected HTTP requests or decoded outcomes", () => {
    const host = openAuthedRemoteHost();
    try {
      const cases: ReadonlyArray<
        readonly [EngineRemoteContainerMutationInput, ExpectedRemoteOutcome]
      > = [
        [
          {
            ...BASE_CREDS,
            claimToken: CLAIM,
            containerId: CONTAINER_ID,
            operation: "create",
            parentProjection: {},
          },
          {
            errorIncludes: "parent projection missing containerId",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            ...BASE_CREDS,
            containerId: CONTAINER_ID,
            operation: "share",
            projection: {},
            recipient: { accessLevel: "read", kind: "user", userId: USER_ID },
          },
          {
            errorIncludes: `missing userTarget for '${USER_ID}'`,
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            ...BASE_CREDS,
            claimToken: CLAIM,
            containerId: CONTAINER_ID,
            destinationParentId: ORG_ID,
            operation: "move",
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
            ...BASE_CREDS,
            claimToken: CLAIM,
            operation: "rekey",
            projection: {},
          },
          {
            errorIncludes: "projection missing valid path",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            ...BASE_CREDS,
            claimToken: CLAIM,
            operation: "revoke",
            projection: {},
            subjectId: USER_ID,
            subjectType: "user",
          },
          {
            errorIncludes: "projection missing valid path",
            kind: "local",
            ok: false,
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
