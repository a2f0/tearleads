import { z } from "zod";
import { registerJsonSchemaFragment } from "../../jsonSchema";
import { PendingBlobDeletionsResponseSchema } from "../../response";
import { boundedNonEmptyStringSchema, uuidV4StringSchema } from "../../schema";
import { defineJsonOperation, operationFailures } from "../definition";
import { OrganizationPathParamsSchema } from "../organizations";

const limitDescription = { type: "integer", minimum: 1, maximum: 100 } as const;
const limitInput = registerJsonSchemaFragment(
  z.union([z.number(), z.string()]).refine((value) => {
    if (typeof value === "string" && !/^\d+$/u.test(value)) return false;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 1 && number <= 100;
  }),
  limitDescription,
);
const pageShape = {
  cursor: boundedNonEmptyStringSchema(512).optional(),
  limit: registerJsonSchemaFragment(
    limitInput.transform(Number),
    limitDescription,
  ).optional(),
};
export const PendingBlobDeletionsQuerySchema = z.looseObject(pageShape);
export type PendingBlobDeletionsQuery = z.infer<
  typeof PendingBlobDeletionsQuerySchema
>;
export const RootPendingBlobDeletionsQuerySchema = z.looseObject({
  ...pageShape,
  organizationId: uuidV4StringSchema.optional(),
});
export type RootPendingBlobDeletionsQuery = z.infer<
  typeof RootPendingBlobDeletionsQuerySchema
>;

export const listRootPendingBlobDeletionsOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 403, 404, 409, 500]),
  id: "root.blobs.pendingDeletion.list",
  summary: "List pending blob deletions across organizations",
  description:
    "Root-only, audited read-only lifecycle metadata, ordered by blob id. Includes grace-period orphans and durable physical-deletion work; never exposes object keys or blob content. Eligibility is a database-clock snapshot, not a promised deletion time. Pass nextAfterId as cursor; pages default to 50 and are bounded to 100.",
  method: "GET",
  params: z.strictObject({}),
  path: "/root/blobs/pending-deletion",
  query: RootPendingBlobDeletionsQuerySchema,
  responses: { 200: PendingBlobDeletionsResponseSchema },
});

function defineOrganizationPendingBlobDeletionsOperation<
  const Id extends string,
  const Path extends `/${string}`,
>(spec: {
  readonly id: Id;
  readonly summary: string;
  readonly description: string;
  readonly path: Path;
}) {
  return defineJsonOperation({
    auth: "session",
    ...operationFailures([400, 401, 403, 404, 409, 500]),
    ...spec,
    method: "GET",
    params: OrganizationPathParamsSchema,
    query: PendingBlobDeletionsQuerySchema,
    responses: { 200: PendingBlobDeletionsResponseSchema },
  });
}

export const listOrganizationPendingBlobDeletionsOperation =
  defineOrganizationPendingBlobDeletionsOperation({
    id: "organizations.blobs.pendingDeletion.list",
    summary: "List an organization's pending blob deletions",
    description:
      "Requires current verified organization administrator policy. Read-only lifecycle metadata ordered by blob id, including pending physical deletion after pruning. Active, rebound and physically deleted blobs are omitted. Eligibility is a snapshot, not a promised deletion time. Pass nextAfterId as cursor; pages default to 50 and are bounded to 100.",
    path: "/organizations/{organizationId}/blobs/pending-deletion",
  });

export const listAccessibleOrganizationPendingBlobDeletionsOperation =
  defineOrganizationPendingBlobDeletionsOperation({
    id: "organizations.blobs.pendingDeletion.listAccessible",
    summary:
      "List pending blob deletions accessible to a current organization member",
    description:
      "Requires current verified direct organization membership and verified read access to at least one live document with verifiable binding or post-pruning deletion provenance for each returned blob. Covers grace-period, eligible, and deletion-pending blobs with recorded provenance; pruned rows and blobs without verifiable provenance fail closed and are omitted. Active, rebound and physically deleted blobs are omitted. Eligibility is a snapshot, not a promised deletion time. Continuation cursors are sealed to the caller and organization and authority is rechecked on every page; pages default to 50 and are bounded to 100.",
    path: "/organizations/{organizationId}/blobs/pending-deletion/accessible",
  });
