import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  GetLocalPolicyHistoryPageResponseSchema,
  LocalPolicyHistoryPageSchema,
  PolicyHistoryEntrySchema,
  PolicyHistoryGrantChangeSchema,
  PolicyHistoryGroupChangeSchema,
  PolicyHistoryGroupDetailsStatus,
  PolicyHistoryMemberChangeSchema,
  PolicyHistoryPrincipalType,
} from "../generated/tearleads/engine/v1/org_policy_history_pb";
import {
  buildGetLocalPolicyHistoryPageRequest,
  mapLocalPolicyHistoryPageResponse,
} from "./engineProtoPolicyHistoryMappers";

describe("engineProtoPolicyHistoryMappers", () => {
  test("encodes valid request fields and rejects invalid beforeVersion or principalType", () => {
    expect(
      buildGetLocalPolicyHistoryPageRequest({
        beforeVersion: 5,
        organizationId: "org-1",
        pinnedStateHash: "hash-5",
        principalId: "org-1",
        principalType: "organization",
      }),
    ).toEqual({
      beforeVersion: 5n,
      organizationId: "org-1",
      pinnedStateHash: "hash-5",
      principalId: "org-1",
      principalType: PolicyHistoryPrincipalType.ORGANIZATION,
    });

    expect(
      buildGetLocalPolicyHistoryPageRequest({
        organizationId: "org-1",
        pinnedStateHash: "hash-1",
        principalId: "grp-1",
        principalType: "group",
      }),
    ).toEqual({
      organizationId: "org-1",
      pinnedStateHash: "hash-1",
      principalId: "grp-1",
      principalType: PolicyHistoryPrincipalType.GROUP,
    });

    for (const invalid of [1, 0, -3, 2.5, Number.NaN]) {
      expect(() =>
        buildGetLocalPolicyHistoryPageRequest({
          beforeVersion: invalid,
          organizationId: "org-1",
          pinnedStateHash: "hash-1",
          principalId: "org-1",
          principalType: "organization",
        }),
      ).toThrow("beforeVersion must be a safe integer >= 2");
    }

    expect(() =>
      buildGetLocalPolicyHistoryPageRequest({
        organizationId: "org-1",
        pinnedStateHash: "hash-1",
        principalId: "org-1",
        principalType: "invalid" as "organization",
      }),
    ).toThrow("unsupported policy history principalType");
  });

  test("decodes populated page with ready, pending, unavailable groups and null groupChanges", () => {
    const response = create(GetLocalPolicyHistoryPageResponseSchema, {
      page: create(LocalPolicyHistoryPageSchema, {
        entries: [
          create(PolicyHistoryEntrySchema, {
            changes: [
              create(PolicyHistoryMemberChangeSchema, {
                changeType: "added",
                nextRole: "admin",
                userId: "user-alice",
              }),
            ],
            createdAt: "2026-01-02T00:00:00.000Z",
            groupChanges: [
              create(PolicyHistoryGroupChangeSchema, {
                changes: [
                  create(PolicyHistoryMemberChangeSchema, {
                    changeType: "added",
                    nextRole: "member",
                    userId: "user-bob",
                  }),
                ],
                changeType: "updated",
                grantChanges: [
                  create(PolicyHistoryGrantChangeSchema, {
                    containerId: "ctr-1",
                    nextAccess: "write",
                    previousAccess: "read",
                  }),
                ],
                groupDetailsStatus: PolicyHistoryGroupDetailsStatus.READY,
                groupId: "grp-ready",
                hasDetails: true,
                keyEpoch: 3n,
                previousKeyEpoch: 2n,
                previousVersion: 4n,
                version: 5n,
              }),
              create(PolicyHistoryGroupChangeSchema, {
                changeType: "updated",
                groupDetailsStatus: PolicyHistoryGroupDetailsStatus.PENDING,
                groupId: "grp-pending",
                hasDetails: false,
                keyEpoch: 2n,
                previousKeyEpoch: 1n,
                previousVersion: 1n,
                version: 2n,
              }),
              create(PolicyHistoryGroupChangeSchema, {
                changeType: "deleted",
                groupDetailsStatus: PolicyHistoryGroupDetailsStatus.UNAVAILABLE,
                groupId: "grp-gone",
                hasDetails: false,
                keyEpoch: 1n,
                version: 1n,
              }),
            ],
            hasGroupChanges: true,
            keyEpoch: 2n,
            memberCount: 3n,
            signedAt: "2026-01-02T00:00:00.000Z",
            signerUserId: "user-alice",
            signerUserKeyFingerprint: "fp-alice",
            stateHash: "hash-2",
            version: 2n,
          }),
          create(PolicyHistoryEntrySchema, {
            changes: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            groupChanges: [],
            hasGroupChanges: false,
            keyEpoch: 1n,
            memberCount: 1n,
            signedAt: "2026-01-01T00:00:00.000Z",
            signerUserId: "user-alice",
            signerUserKeyFingerprint: "fp-alice",
            stateHash: "hash-1",
            version: 1n,
          }),
        ],
        isComplete: false,
        nextBeforeVersion: 1n,
        principalId: "org-1",
        principalType: PolicyHistoryPrincipalType.ORGANIZATION,
      }),
    });

    expect(mapLocalPolicyHistoryPageResponse(response)).toEqual({
      entries: [
        {
          changes: [
            {
              changeType: "added",
              nextRole: "admin",
              previousRole: null,
              userId: "user-alice",
            },
          ],
          createdAt: "2026-01-02T00:00:00.000Z",
          groupChanges: [
            {
              changes: [
                {
                  changeType: "added",
                  nextRole: "member",
                  previousRole: null,
                  userId: "user-bob",
                },
              ],
              changeType: "updated",
              grantChanges: [
                {
                  containerId: "ctr-1",
                  nextAccess: "write",
                  previousAccess: "read",
                },
              ],
              groupDetailsStatus: "ready",
              groupId: "grp-ready",
              keyEpoch: 3,
              previousKeyEpoch: 2,
              previousVersion: 4,
              version: 5,
            },
            {
              changes: null,
              changeType: "updated",
              grantChanges: null,
              groupDetailsStatus: "pending",
              groupId: "grp-pending",
              keyEpoch: 2,
              previousKeyEpoch: 1,
              previousVersion: 1,
              version: 2,
            },
            {
              changes: null,
              changeType: "deleted",
              grantChanges: null,
              groupDetailsStatus: "unavailable",
              groupId: "grp-gone",
              keyEpoch: 1,
              previousKeyEpoch: null,
              previousVersion: null,
              version: 1,
            },
          ],
          keyEpoch: 2,
          memberCount: 3,
          signedAt: "2026-01-02T00:00:00.000Z",
          signerUserId: "user-alice",
          signerUserKeyFingerprint: "fp-alice",
          stateHash: "hash-2",
          version: 2,
        },
        {
          changes: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          groupChanges: null,
          keyEpoch: 1,
          memberCount: 1,
          signedAt: "2026-01-01T00:00:00.000Z",
          signerUserId: "user-alice",
          signerUserKeyFingerprint: "fp-alice",
          stateHash: "hash-1",
          version: 1,
        },
      ],
      isComplete: false,
      nextBeforeVersion: 1,
      principalId: "org-1",
      principalType: "organization",
    });

    expect(
      mapLocalPolicyHistoryPageResponse(
        create(GetLocalPolicyHistoryPageResponseSchema, {}),
      ),
    ).toBeNull();
  });
});
