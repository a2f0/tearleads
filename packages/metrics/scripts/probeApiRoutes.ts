#!/usr/bin/env bun
/**
 * Prints the route table Hono registers for the `packages/api` checkout given
 * as the first argument, as one marked JSON line. `collectApiSurface.ts` runs
 * it inside historic worktrees, where it imports nothing but the app itself,
 * found the way each era exported it: `routeApp` from `src/routeApp.ts`
 * (April 2026 on), else `app` from `src/index.ts`.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  API_ROUTES_MARKER,
  type HonoRoute,
  isHonoRoute,
} from "../src/apiSurfaceLogic";

interface HonoLike {
  readonly routes: readonly HonoRoute[];
  readonly fetch: unknown;
}

function isHono(value: unknown): value is HonoLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "routes" in value &&
    Array.isArray(value.routes) &&
    value.routes.every(isHonoRoute) &&
    "fetch" in value &&
    typeof value.fetch === "function"
  );
}

const ENTRY_POINTS = [
  { file: "routeApp.ts", exportName: "routeApp" },
  { file: "index.ts", exportName: "app" },
] as const;

async function findRouteApp(apiDir: string): Promise<HonoLike> {
  for (const entry of ENTRY_POINTS) {
    const file = join(apiDir, "src", entry.file);
    if (!existsSync(file)) continue;
    const module: Record<string, unknown> = await import(
      pathToFileURL(file).href
    );
    const app = module[entry.exportName];
    if (isHono(app)) return app;
  }
  throw new Error(
    `No Hono app found in ${apiDir}: expected routeApp from src/routeApp.ts or app from src/index.ts.`,
  );
}

if (import.meta.main) {
  const apiDir = process.argv[2];
  if (!apiDir) throw new Error("Usage: probeApiRoutes.ts <api package dir>");
  const app = await findRouteApp(resolve(apiDir));
  const routes = app.routes.map(({ method, path }) => ({ method, path }));
  // The leading newline ends any unterminated line the app wrote, and exiting
  // only once the write flushes keeps a piped table whole. Exit explicitly
  // because imported modules may hold timers or sockets open.
  process.stdout.write(
    `\n${API_ROUTES_MARKER}${JSON.stringify(routes)}\n`,
    () => process.exit(0),
  );
}
