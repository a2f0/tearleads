import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ResolveDisplayIdentitiesResponseSchema } from "../generated/tearleads/engine/v1/org_display_identities_pb";
import { OrgReadModelSchema } from "../generated/tearleads/engine/v1/org_pb";
import {
  buildResolveDisplayIdentitiesRequest,
  mapOrgReadModel,
  mapResolveDisplayIdentitiesResponse,
} from "./engineProtoOrgMappers";

test("members, groups and grants keep the times and keys that are stored", () => {
  const model = mapOrgReadModel(
    create(OrgReadModelSchema, {
      directoryUsers: [
        {
          createdAt: "user-created",
          displayName: "Ada Lovelace",
          joinedAt: "joined",
          updatedAt: "updated",
        },
      ],
      grants: [
        {
          createdAt: "grant-created",
          metadataAccessEpoch: 7n,
          metadataAccessStateHash: "access-hash",
          metadataDocumentId: "metadata",
          updatedAt: "grant-updated",
        },
        { createdAt: "grant-created" },
      ],
      groups: [{ createdAt: "group-created" }],
      organizationId: "org-1",
    }),
  );
  expect(model.directoryUsers[0]).toMatchObject({
    createdAt: "user-created",
    displayName: "Ada Lovelace",
    joinedAt: "joined",
  });
  expect(model.groups[0]?.createdAt).toBe("group-created");
  expect(model.grants[0]).toMatchObject({
    createdAt: "grant-created",
    metadataAccessEpoch: 7,
    metadataAccessStateHash: "access-hash",
    metadataDocumentId: "metadata",
    updatedAt: "grant-updated",
  });
  expect(model.grants[1]?.metadataDocumentId).toBeNull();
});

test("resolveDisplayIdentities request builder and response mapper round-trip cleanly", () => {
  expect(
    buildResolveDisplayIdentitiesRequest({
      deviceIds: ["dev-1", "root"],
      identityTrustDomain: "https://api.example",
      organizationId: "org-1",
      requesterUserId: "user-1",
      userIds: ["user-1", "user-2"],
    }),
  ).toEqual({
    deviceIds: ["dev-1", "root"],
    identityTrustDomain: "https://api.example",
    organizationId: "org-1",
    requesterUserId: "user-1",
    userIds: ["user-1", "user-2"],
  });

  const mapped = mapResolveDisplayIdentitiesResponse(
    create(ResolveDisplayIdentitiesResponseSchema, {
      devices: [
        {
          deviceId: "dev-1",
          deviceLabel: "MacBook Pro",
          fallbackLabel: "MacBook Pro",
          isCurrentDevice: true,
        },
        {
          deviceId: "root",
          fallbackLabel: "Root key",
          isCurrentDevice: false,
        },
      ],
      users: [
        {
          displayName: "Ada Lovelace",
          fallbackLabel: "Ada Lovelace",
          isSelf: false,
          profileDocumentId: "doc-ada",
          rosterStatus: "active",
          userId: "user-2",
        },
      ],
    }),
  );
  expect(mapped).toEqual({
    devices: [
      {
        deviceId: "dev-1",
        deviceLabel: "MacBook Pro",
        fallbackLabel: "MacBook Pro",
        isCurrentDevice: true,
      },
      {
        deviceId: "root",
        deviceLabel: null,
        fallbackLabel: "Root key",
        isCurrentDevice: false,
      },
    ],
    users: [
      {
        displayName: "Ada Lovelace",
        fallbackLabel: "Ada Lovelace",
        isSelf: false,
        profileDocumentId: "doc-ada",
        rosterStatus: "active",
        userId: "user-2",
      },
    ],
  });
});
