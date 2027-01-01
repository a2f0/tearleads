import {
  liftRootIdentitySuspensionOperation,
  suspendRootIdentityOperation,
} from "@tearleads/validators/operation";
import type { RootIdentitySuspensionResponse } from "@tearleads/validators/response";
import { RootIdentityError } from "../../services/root/identities";
import {
  liftIdentitySuspension,
  suspendIdentity,
} from "../../services/root/identitySuspension";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

/**
 * Account suspension, the console's only write. The request is recorded
 * before anything changes, refused ones included, so an operator's attempt to
 * suspend a root identity is on the trail too.
 */
export function createRootSuspensionRoute(deps: RootRouterDeps) {
  const { destroyUserSession, listUserSessions, runtime } = deps;
  const root = createRootRouteBuilder(deps, RootIdentityError);

  root.onUserParam(
    suspendRootIdentityOperation,
    async (userId): Promise<RootIdentitySuspensionResponse> => ({
      identity: await suspendIdentity(
        runtime,
        { destroyUserSession, listUserSessions },
        userId,
      ),
    }),
  );

  root.onUserParam(
    liftRootIdentitySuspensionOperation,
    async (userId): Promise<RootIdentitySuspensionResponse> => ({
      identity: await liftIdentitySuspension(runtime, userId),
    }),
  );

  return root.route;
}
