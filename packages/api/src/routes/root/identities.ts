import {
  getRootIdentityOperation,
  listRootIdentitiesOperation,
  listRootIdentityOrganizationsOperation,
} from "@tearleads/validators/operation";
import type {
  RootIdentitiesResponse,
  RootIdentityDetailResponse,
  RootIdentityOrganizationsResponse,
  RootIdentitySessionResponse,
} from "@tearleads/validators/response";
import { SHA256_HEX_LENGTH } from "@tearleads/validators/util";
import type { UserSessionSummary } from "../../middleware/session";
import {
  getIdentity,
  getIdentityDeviceChain,
  getIdentityOrganizations,
  listIdentities,
  RootIdentityError,
  resolveIdentityIdByFingerprint,
} from "../../services/root/identities";
import { queryParamsValidator } from "../../validators/queryParams";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

function toSessionResponse(
  session: UserSessionSummary,
): RootIdentitySessionResponse {
  return {
    createdAt: new Date(session.createdAt).toISOString(),
    id: session.id,
    ipAddresses: session.ipAddresses,
    lastActiveAt: new Date(session.lastActiveAt).toISOString(),
    lastActiveIp: session.lastActiveIp,
    signingKeyFingerprint: session.fingerprint,
  };
}

/** An identity with its device chain size and live sessions; 404 when missing. */
async function loadIdentityDetail(
  runtime: RootRouterDeps["runtime"],
  listUserSessions: RootRouterDeps["listUserSessions"],
  userId: string,
): Promise<RootIdentityDetailResponse> {
  const identity = await getIdentity(runtime, userId);
  const [deviceChain, sessions] = await Promise.all([
    getIdentityDeviceChain(runtime, userId),
    // No token belongs to the operator here, so no session is "current".
    listUserSessions({ currentToken: "", userId }),
  ]);
  return { deviceChain, identity, sessions: sessions.map(toSessionResponse) };
}

function isRootOnlyFlag(value: boolean | string | undefined): boolean {
  return value === true || value === "true";
}

export function createRootIdentitiesRoute(deps: RootRouterDeps) {
  const { listUserSessions, runtime } = deps;
  const root = createRootRouteBuilder(deps, RootIdentityError);

  root.onQuery(
    listRootIdentitiesOperation,
    queryParamsValidator(listRootIdentitiesOperation.query, "Invalid query"),
    async ({ fingerprint, rootOnly, userId }) => {
      const onlyRoot = isRootOnlyFlag(rootOnly);
      // A listing narrowed to one exact user ID or full fingerprint is a
      // lookup of that identity, so it also lands in that identity's audit
      // trail. Resolving the fingerprint reads only the user ID.
      const fingerprintUserId =
        fingerprint?.length === SHA256_HEX_LENGTH
          ? await resolveIdentityIdByFingerprint(runtime, fingerprint)
          : null;
      return {
        filters: {
          fingerprint,
          rootOnly: onlyRoot ? "true" : undefined,
          userId,
        },
        targetUserId: userId ?? fingerprintUserId ?? undefined,
      };
    },
    ({
      cursor,
      fingerprint,
      limit,
      rootOnly,
      userId,
    }): Promise<RootIdentitiesResponse> =>
      listIdentities(runtime, {
        cursor,
        fingerprintPrefix: fingerprint,
        limit: limit === undefined ? undefined : Number(limit),
        rootOnly: isRootOnlyFlag(rootOnly),
        userId,
      }),
  );

  root.onUserParam(
    getRootIdentityOperation,
    (userId): Promise<RootIdentityDetailResponse> =>
      loadIdentityDetail(runtime, listUserSessions, userId),
  );

  root.onUserParam(
    listRootIdentityOrganizationsOperation,
    async (userId): Promise<RootIdentityOrganizationsResponse> => ({
      organizations: await getIdentityOrganizations(runtime, userId),
    }),
  );

  return root.route;
}
