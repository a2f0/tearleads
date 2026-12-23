import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mapOrgReadModel } from "./engineProtoOrgMappers";
import { OrgReadModelSchema } from "./generated/tearleads/engine/v1/org_pb";

test("members, groups and grants keep the times and keys that are stored", () => {
  const model = mapOrgReadModel(
    create(OrgReadModelSchema, {
      directoryUsers: [
        { createdAt: "user-created", joinedAt: "joined", updatedAt: "updated" },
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
