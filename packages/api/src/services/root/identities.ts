import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { isUuidV4String } from "@tearleads/validators/util";
import { z } from "zod";
import { decodeCursor, encodeCursor } from "../../utils/cursor";
import {
  findRootIdentityIdByFingerprint,
  getRootIdentity,
} from "../../workflows/root/identityDetail";
import { loadRootIdentityDeviceChain } from "../../workflows/root/identityDeviceChain";
import {
  listRootIdentityOrganizations,
  type RootIdentityOrganization,
} from "../../workflows/root/identityOrganizations";
import type { RootIdentitySummary } from "../../workflows/root/identitySummary";
import { listRootIdentities } from "../../workflows/root/listIdentities";
import { loadRootOperatorOrganizationId } from "../../workflows/root/operatorOrganization";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import type { ApiServiceRuntime } from "../runtime";

const DEFAULT_ROOT_IDENTITY_PAGE_SIZE = 50;
const MAX_ROOT_IDENTITY_PAGE_SIZE = 200;

export class RootIdentityError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

interface ListRootIdentitiesPageInput {
  readonly cursor?: string | undefined;
  readonly fingerprintPrefix?: string | undefined;
  readonly limit?: number | undefined;
  readonly rootOnly?: boolean | undefined;
  readonly userId?: string | undefined;
}

interface RootIdentitiesPage {
  readonly identities: RootIdentitySummary[];
  readonly nextCursor: string | null;
}

interface RootIdentityCursor {
  readonly afterUserId: string;
}

// Unknown keys never carried meaning; parsing drops them.
const rootIdentityCursorSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(z.object({ afterUserId: z.string().refine(isUuidV4String) }));

function parseRootIdentityCursor(
  payload: unknown,
): RootIdentityCursor | undefined {
  return rootIdentityCursorSchema.safeParse(payload).data;
}

export async function listIdentities(
  runtime: ApiServiceRuntime,
  input: ListRootIdentitiesPageInput,
): Promise<RootIdentitiesPage> {
  const cursor =
    input.cursor === undefined
      ? undefined
      : decodeCursor(
          input.cursor,
          parseRootIdentityCursor,
          () => new RootIdentityError("Invalid cursor", 400),
        );
  const limit = Math.min(
    input.limit ?? DEFAULT_ROOT_IDENTITY_PAGE_SIZE,
    MAX_ROOT_IDENTITY_PAGE_SIZE,
  );

  const result = await listRootIdentities(runtime.db, {
    afterUserId: cursor?.afterUserId,
    fingerprintPrefix: input.fingerprintPrefix,
    limit,
    rootOnly: input.rootOnly === true,
    userId: input.userId,
  });

  return {
    identities: result.identities,
    nextCursor:
      result.nextAfterUserId === null
        ? null
        : encodeCursor({ afterUserId: result.nextAfterUserId }),
  };
}

const loadIdentity = createDatabaseWorkflowService(getRootIdentity);

export async function getIdentity(
  runtime: ApiServiceRuntime,
  userId: string,
): Promise<RootIdentitySummary> {
  const identity = await loadIdentity(runtime, userId);
  if (!identity) {
    throw new RootIdentityError("User not found", 404);
  }
  return identity;
}

/** An identity's device chain size, or null when it stores no chain state. */
export const getIdentityDeviceChain = createDatabaseWorkflowService(
  loadRootIdentityDeviceChain,
);

const loadIdentityOrganizations = createDatabaseWorkflowService(
  listRootIdentityOrganizations,
);

export async function getIdentityOrganizations(
  runtime: ApiServiceRuntime,
  userId: string,
): Promise<RootIdentityOrganization[]> {
  const organizations = await loadIdentityOrganizations(runtime, userId);
  if (!organizations) {
    throw new RootIdentityError("User not found", 404);
  }
  return organizations;
}

/** The operator organization an identity holds root through, or null. */
export const resolveRootOperatorOrganization = createDatabaseWorkflowService(
  loadRootOperatorOrganizationId,
);

export const resolveIdentityIdByFingerprint = createDatabaseWorkflowService(
  findRootIdentityIdByFingerprint,
);
