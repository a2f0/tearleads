import {
  createEngineClient,
  createWorkerEngineTransport,
  type EngineClient,
} from "@tearleads/client-sdk";
import { createBrowserRustEngineCoordinator } from "@tearleads/client-sdk/sqlite";
import type { CreateEngineClientOptions } from "app/host/AppHostConfig";

/**
 * Fallback Dedicated Worker Rust engine client for desktop builds running
 * without the native Rust bridge. Kept in a relative module imported after
 * `app/client` so `app/host/cspSafeValidation` configures Zod `jitless` mode
 * before `@tearleads/client-sdk` evaluates any top-level schemas.
 */
export function createFallbackWorkerEngineClient(
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const workerUrl =
    location.protocol === "http:"
      ? "/engine-worker.js"
      : new URL("./engine-worker.js", import.meta.url);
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
    workerUrl,
  });
  return Promise.resolve(
    createEngineClient(
      createWorkerEngineTransport(coordinator, {
        closeCoordinatorOnClose: true,
      }),
    ),
  );
}
