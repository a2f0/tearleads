import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalMemberEnvelopesOperation,
  getPrincipalPolicyOperation,
  operationRoutePath,
  putPrincipalPolicyOperation,
} from "@tearleads/validators/operation";
import type {
  CommitOrganizationGroupPolicyResponse,
  CurrentPrincipalMemberEnvelopesResponse,
  PrincipalPolicyMutationResponse,
  PrincipalPolicyReadResponse,
} from "@tearleads/validators/response";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import type { RosterTwoFactorSessionStore } from "../../services/organizations/orgManager";
import { getCurrentPrincipalPolicy } from "../../services/principals/getCurrentPrincipalPolicy";
import { getPrincipalMemberEnvelopes } from "../../services/principals/getPrincipalMemberEnvelopes";
import {
  commitOrganizationGroupPolicy,
  putPrincipalPolicy,
} from "../../services/principals/putPrincipalPolicy";
import { PrincipalPolicyError } from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { publishBestEffort } from "../../utils/publishBestEffort";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { registerProjectionPolicyHistoryRoute } from "./history";
import { toPrincipalHistoryPreparationResponse } from "./preparationResponse";

interface PrincipalPolicyRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
  /** Sweeps unverified sessions for re-activated members whose 2FA requirement resumes. */
  readonly sessions?: RosterTwoFactorSessionStore | undefined;
}

async function revokeUnverifiedSessionsForUsers(
  sessions: RosterTwoFactorSessionStore | undefined,
  userIds: readonly string[],
): Promise<void> {
  if (!sessions || userIds.length === 0) return;
  await Promise.all(
    userIds.map(async (userId) => {
      const live = await sessions.listUserSessions({
        currentToken: "",
        userId,
      });
      await Promise.all(
        live
          .filter((session) => !session.twoFactorVerified)
          .map((session) =>
            sessions.destroyUserSession({ sessionId: session.id, userId }),
          ),
      );
    }),
  );
}

// A policy write can make a user newly reachable from a principal that already
// has container grants. Those containers are not in the user's local tree yet,
// so, exactly as a direct "Share With Peer" does, publish a scopeless,
// user-scoped `shared_with_you` for each user who actually gained reachability.
// recipientsForEvent (no container scope) routes it to that user's own sockets,
// whose client re-lists root containers and surfaces the new shares without a
// manual refresh.
//
// The workflow derives this list inside the combined policy transaction and
// returns it only after commit. Ungranted policy changes and existing members
// therefore do not wake root-container sync, while nested-group access gains
// still do because grants on current ancestor principals are included.
//
// Best-effort: the envelopes are already persisted, so a publish failure must
// never turn a committed write into a 500.
async function publishMembershipShareNotifications(
  publish: PrincipalPolicyRouteDeps["publish"],
  userIds: readonly string[],
): Promise<void> {
  // Publish concurrently: the per-member notifications are independent, so
  // awaiting them in series would add each socket's publish latency to the
  // response time of a large group's update.
  await Promise.all(
    userIds.map((userId) =>
      publishBestEffort(
        publish,
        { type: "shared_with_you", userId },
        "membership shared_with_you notification",
      ),
    ),
  );
}

// Container grants name groups or users. Organization policies have no grants
// and must mirror the current Admins projection; only the group mutation can
// change reachability. Directory-only writes must not wake every org container.
async function publishPrincipalAccessChanges(
  publish: PrincipalPolicyRouteDeps["publish"],
  principals: readonly {
    principalType: "group" | "organization";
    principalId: string;
  }[],
  sharedWithYouUserIds: readonly string[],
): Promise<void> {
  await Promise.all(
    principals
      .filter((principal) => principal.principalType === "group")
      .map((principal) =>
        publishBestEffort(
          publish,
          {
            type: "principal_access_changed",
            principalType: principal.principalType,
            principalId: principal.principalId,
          },
          "principal interest invalidation",
        ),
      ),
  );
  await publishMembershipShareNotifications(publish, sharedWithYouUserIds);
}

function toPrincipalPolicyErrorResponse(error: unknown): Response | null {
  const preparation = toPrincipalHistoryPreparationResponse(error);
  if (preparation) return preparation;
  if (error instanceof PrincipalPolicyError) {
    const body = {
      error: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.requiredContainerIds?.length
        ? {
            code: CONTAINER_MUTATION_ERROR_CODES.descendantRekeysRequired,
            requiredContainerIds: [...error.requiredContainerIds],
          }
        : {}),
    };
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
      status: error.status,
    });
  }

  return null;
}

export function createPrincipalPolicyRoute({
  publish,
  requireAuth,
  runtime,
  sessions,
}: PrincipalPolicyRouteDeps) {
  const principalPolicyRoute = new Hono<SessionEnv>();

  principalPolicyRoute.on(
    commitOrganizationGroupPolicyOperation.method,
    operationRoutePath(commitOrganizationGroupPolicyOperation),
    requireAuth,
    jsonRequestValidator(commitOrganizationGroupPolicyOperation.body),
    pathParamsValidator(
      commitOrganizationGroupPolicyOperation.params,
      "Invalid organization group policy route",
    ),
    queryParamsValidator(commitOrganizationGroupPolicyOperation.query),
    async (c) => {
      const { groupId, organizationId } = c.req.valid("param");
      try {
        const result = await commitOrganizationGroupPolicy(
          runtime,
          {
            groupId,
            organizationId,
            readModelCursor: c.req.valid("query").readModelCursor,
            request: c.req.valid("json"),
            requesterUserId: c.get("session").userId,
          },
          c.req.url,
        );
        if (!result.replayed) {
          await revokeUnverifiedSessionsForUsers(
            sessions,
            result.reactivatedTwoFactorRequiredUserIds,
          );
          await publishPrincipalAccessChanges(
            publish,
            [
              result.policy.groupPolicy.head,
              ...(result.policy.memberPolicy
                ? [result.policy.memberPolicy.head]
                : []),
            ],
            result.sharedWithYouUserIds,
          );
        }
        return c.json<CommitOrganizationGroupPolicyResponse>(result.policy);
      } catch (error) {
        const response = toPrincipalPolicyErrorResponse(error);
        if (response) return response;
        throw error;
      }
    },
  );

  const readDeps = { requireAuth, runtime };
  registerPolicyReadRoute(principalPolicyRoute, readDeps);
  registerMemberEnvelopesReadRoute(principalPolicyRoute, readDeps);
  registerProjectionPolicyHistoryRoute(principalPolicyRoute, readDeps);
  registerPutPrincipalPolicyRoute(principalPolicyRoute, {
    publish,
    requireAuth,
    runtime,
    sessions,
  });

  return principalPolicyRoute;
}

function registerPutPrincipalPolicyRoute(
  principalPolicyRoute: Hono<SessionEnv>,
  { publish, requireAuth, runtime, sessions }: PrincipalPolicyRouteDeps,
): void {
  principalPolicyRoute.on(
    putPrincipalPolicyOperation.method,
    operationRoutePath(putPrincipalPolicyOperation),
    requireAuth,
    jsonRequestValidator(putPrincipalPolicyOperation.body),
    pathParamsValidator(
      putPrincipalPolicyOperation.params,
      "Invalid principal route",
    ),
    async (c) => {
      const { principalId, principalType } = c.req.valid("param");

      try {
        const result = await putPrincipalPolicy(
          runtime,
          {
            ...c.req.valid("json"),
            expectedPrincipalType: principalType,
            expectedPrincipalId: principalId,
            requesterUserId: c.get("session").userId,
          },
          c.req.url,
        );
        await revokeUnverifiedSessionsForUsers(
          sessions,
          result.reactivatedTwoFactorRequiredUserIds,
        );
        await publishPrincipalAccessChanges(
          publish,
          [{ principalType, principalId }],
          result.sharedWithYouUserIds,
        );
        return c.json<PrincipalPolicyMutationResponse>(result.policy);
      } catch (error) {
        const response = toPrincipalPolicyErrorResponse(error);
        if (response) {
          return response;
        }

        throw error;
      }
    },
  );
}

function registerPolicyReadRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: Omit<PrincipalPolicyRouteDeps, "publish">,
): void {
  route.on(
    getPrincipalPolicyOperation.method,
    operationRoutePath(getPrincipalPolicyOperation),
    requireAuth,
    queryParamsValidator(getPrincipalPolicyOperation.query),
    pathParamsValidator(
      getPrincipalPolicyOperation.params,
      "Invalid principal route",
    ),
    async (c) => {
      const { principalId, principalType } = c.req.valid("param");

      try {
        const result = await getCurrentPrincipalPolicy(runtime, {
          ...c.req.valid("query"),
          principalId,
          principalType,
          requesterUserId: c.get("session").userId,
        });
        c.header("Cache-Control", "private, no-store");
        return c.json<PrincipalPolicyReadResponse>(result);
      } catch (error) {
        const response = toPrincipalPolicyErrorResponse(error);
        if (response) {
          return response;
        }

        throw error;
      }
    },
  );
}

function registerMemberEnvelopesReadRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: Omit<PrincipalPolicyRouteDeps, "publish">,
): void {
  route.on(
    getPrincipalMemberEnvelopesOperation.method,
    operationRoutePath(getPrincipalMemberEnvelopesOperation),
    requireAuth,
    queryParamsValidator(getPrincipalMemberEnvelopesOperation.query),
    pathParamsValidator(
      getPrincipalMemberEnvelopesOperation.params,
      "Invalid principal route",
    ),
    async (c) => {
      const { principalId, principalType } = c.req.valid("param");
      try {
        const result = await getPrincipalMemberEnvelopes(runtime, {
          ...c.req.valid("query"),
          principalId,
          principalType,
          requesterUserId: c.get("session").userId,
        });
        c.header("Cache-Control", "private, no-store");
        return c.json<CurrentPrincipalMemberEnvelopesResponse>(result);
      } catch (error) {
        const response = toPrincipalPolicyErrorResponse(error);
        if (response) return response;
        throw error;
      }
    },
  );
}
