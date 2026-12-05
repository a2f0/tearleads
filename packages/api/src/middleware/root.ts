import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { assertOrganizationTwoFactorStanding } from "../utils/requestTwoFactorStanding";
import type { SessionEnv } from "./session";

/** The operator organization a user holds root through, or null. */
type RootOrganizationLookup = (userId: string) => Promise<string | null>;

/**
 * Gate for the internal `/root` administration routes. Runs after
 * `requireAuth` and admits only administrators of the operator organization,
 * the one organization whose signed Admins group confers root. A session that
 * organization requires two-factor sign-in of, and that did not pass a second
 * factor, is refused like any of the organization's own routes.
 */
export function createRequireRoot(
  resolveRootOrganization: RootOrganizationLookup,
): MiddlewareHandler<SessionEnv> {
  return createMiddleware<SessionEnv>(async (c, next) => {
    const session = c.get("session");
    if (!session) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const organizationId = await resolveRootOrganization(session.userId);
    if (organizationId === null) {
      return c.json({ error: "Forbidden" }, 403);
    }
    assertOrganizationTwoFactorStanding(organizationId);

    return next();
  });
}
