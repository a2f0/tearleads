import type { CoLocatedRustEngineCoordinator } from "../sqlite/engine-worker/coLocatedRustCoordinatorTypes";
import type { EngineTransport } from "./engineClientTypes";

export interface CreateWorkerEngineTransportOptions {
  /**
   * When `true`, calling `EngineClient.close()` also closes the underlying
   * coordinator. Defaults to `false` so shared tab coordinators stay open
   * across individual view unmounts.
   */
  readonly closeCoordinatorOnClose?: boolean;
}

/**
 * Wraps a {@link CoLocatedRustEngineCoordinator} (Dedicated Worker + Web Locks
 * + BroadcastChannel) as an {@link EngineTransport} for {@link createEngineClient}.
 */
export function createWorkerEngineTransport(
  coordinator: CoLocatedRustEngineCoordinator,
  options: CreateWorkerEngineTransportOptions = {},
): EngineTransport {
  const closeCoordinatorOnClose = options.closeCoordinatorOnClose ?? false;
  return {
    close() {
      return closeCoordinatorOnClose ? coordinator.close() : undefined;
    },
    deleteDatabase() {
      return coordinator.deleteDatabase();
    },
    execute(command) {
      return coordinator.execute(command);
    },
    subscribePushEvents(handlers) {
      return coordinator.subscribePushEvents(handlers);
    },
  };
}
