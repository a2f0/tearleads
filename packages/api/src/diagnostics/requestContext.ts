import type { ApiRequestContext } from "@tearleads/diagnostics/server";
import type { Context } from "hono";
import { matchedRoutes } from "hono/route";

/**
 * Registered templates only, never the URL or its parameter values. Middleware
 * calls this after `next()`, when `c.req.routeIndex` names that middleware
 * again, so take the first match that names a method: only middleware is
 * registered for all of them.
 */
export function routeTemplate(c: Context): string {
  const route = matchedRoutes(c).find(({ method }) => method !== "ALL");
  if (!route) return "unmatched";
  return route.path.replace(/:([^/]+)/g, "{$1}");
}

export function apiRequestContext(
  c: Context,
  status: number,
): ApiRequestContext | undefined {
  try {
    return { route: routeTemplate(c), method: c.req.method, status };
  } catch {
    // Diagnostic context must never replace the application's error response.
    return undefined;
  }
}
