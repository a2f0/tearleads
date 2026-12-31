import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { readGroupMetadata } from "@tearleads/crypto";
import { OrganizationManagerError } from "../errors";
import { isOrganizationGroupMetadataKey } from "./groupMetadataKeyScope";

const GROUP_METADATA_FORMAT_ERRORS: ReadonlySet<string> = new Set([
  "Group metadata format is invalid",
  "Built-in group metadata contains unexpected fields",
  "Encrypted group metadata is invalid",
]);

/** The API checks opaque routing and shape; it never receives a display name. */
export function assertCreatedGroupPolicyName(input: {
  readonly ciphertext: string;
  readonly groupId: string;
  readonly organizationId: string;
  readonly builtinRole?: "admins" | "members";
}): void {
  let metadata: ReturnType<typeof readGroupMetadata>;
  try {
    metadata = readGroupMetadata(input.ciphertext);
  } catch (cause) {
    const message =
      cause instanceof Error && GROUP_METADATA_FORMAT_ERRORS.has(cause.message)
        ? cause.message
        : "Invalid group metadata";
    throw new OrganizationManagerError(message, 400);
  }
  if (input.builtinRole) {
    if (!("role" in metadata) || metadata.role !== input.builtinRole) {
      throw new OrganizationManagerError(
        "Built-in group role does not match",
        400,
      );
    }
    return;
  }
  if (
    "role" in metadata ||
    metadata.groupId !== input.groupId ||
    metadata.organizationId !== input.organizationId
  ) {
    throw new OrganizationManagerError(
      "Encrypted group metadata scope does not match",
      400,
    );
  }
}

/** A custom group's name must cite a key of the organization metadata container. */
export async function assertCreatedGroupPolicyNameKey(input: {
  readonly ciphertext: string;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<void> {
  const metadata = readGroupMetadata(input.ciphertext);
  if (
    "role" in metadata ||
    !(await isOrganizationGroupMetadataKey({
      containerId: metadata.containerId,
      containerKeyEpochId: metadata.containerKeyEpochId,
      executor: input.executor,
      organizationId: input.organizationId,
    }))
  ) {
    throw new OrganizationManagerError(
      "Encrypted group metadata must cite the organization metadata container key",
      400,
    );
  }
}
