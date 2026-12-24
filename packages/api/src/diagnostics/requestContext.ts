import type { ApiRequestContext } from "@tearleads/diagnostics/server";
import type { Context } from "hono";
import { matchedRoutes } from "hono/route";

/**
 * Registered templates only, never the URL or its parameter values. Middleware
 * calls this after `next()`, when `c.req.routeIndex` names that middleware
 * again, so take the first match that is not application-wide middleware.
 */
export function routeTemplate(c: Context): string {
  const route = matchedRoutes(c).find(
    ({ method, path }) => method !== "ALL" || path !== "/*",
  );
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
