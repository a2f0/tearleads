import {
  createEngineClient,
  createWorkerEngineTransport,
  type EngineClient,
} from "@tearleads/client-sdk";
import { createBrowserRustEngineCoordinator } from "@tearleads/client-sdk/sqlite";
import type { CreateEngineClientOptions } from "app/host/AppHostConfig";

/**
 * Opens the browser `/engine-worker.js` Rust engine client. Kept in a relative
 * helper module imported after `app/client` so `app/host/cspSafeValidation`
 * enables Zod `jitless` mode before `@tearleads/client-sdk` initializes any
 * top-level schemas.
 */
export async function createWebEngineClient(
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const coordinator = createBrowserRustEngineCoordinator({
    openOptions: {
      cipher: "chacha20",
      dbName: options.dbName,
      key: options.key,
      persistence: options.persistence,
      ...(options.runtimePeerSeed !== undefined
        ? { runtimePeerSeed: options.runtimePeerSeed }
        : {}),
      scopeKey: options.scopeKey,
    },
  });
  return createEngineClient(
    createWorkerEngineTransport(coordinator, {
      closeCoordinatorOnClose: true,
    }),
  );
}
