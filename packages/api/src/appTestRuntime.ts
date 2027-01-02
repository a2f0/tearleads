import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import type { createRealtimeGateway } from "./realtime/realtimeGateway";
import type { WebSocketTicketIdentity } from "./realtime/wsIdentity";
import { runOrganizationPurgeMaintenance } from "./services/billing/organizationPurge";
import { getDefaultApiServiceRuntime } from "./services/runtime";

export { initializeApiDatabase } from "@tearleads/api-shared/postgres";
export { resetKeyValueStore } from "./adapters/keyValueStore";
export { createSignedMemoryBlobObjectStore } from "./adapters/signedMemoryBlobObjectStore";
export {
  createDestroySession,
  createDestroyUserSession,
  createIsLiveUserSession,
  createListUserSessions,
  createRequireAuth,
  createSessionTokenIssuer,
} from "./middleware/session";
export { authorizeContainerAccessWithWorkflow } from "./realtime/containerInterestAccess";
export { createRealtimeGateway } from "./realtime/realtimeGateway";
export { resolveWebSocketUpgrade } from "./realtime/websocketUpgrade";
export { createWebSocketTicketConsumer } from "./realtime/wsTicket";
export { createRouteApp, routeApp } from "./routeApp";
export { readOrganizationMembershipsRevision } from "./services/organizations/memberships";
export { readOrganizationReadModelCursor } from "./services/organizations/orgManager";
export { getDefaultApiServiceRuntime } from "./services/runtime";
export { db };

/**
 * A test server's socket handlers, and the sockets they hold open. `gateway`
 * is read at each event, so a test can replace the gateway while it serves.
 */
export function serveRealtimeSocketsForTest(
  gateway: () => ReturnType<typeof createRealtimeGateway>,
) {
  const openSockets = new Set<Bun.ServerWebSocket<WebSocketTicketIdentity>>();
  const websocket: Bun.WebSocketHandler<WebSocketTicketIdentity> = {
    get maxPayloadLength() {
      return gateway().websocket.maxPayloadLength;
    },
    open(ws) {
      openSockets.add(ws);
      gateway().websocket.open(ws);
    },
    message(ws, message) {
      return gateway().websocket.message(ws, message);
    },
    close(ws) {
      openSockets.delete(ws);
      gateway().websocket.close(ws);
    },
  };
  return { openSockets, websocket };
}

/**
 * Lapses an organization's billing past its retention window and runs the
 * scheduled purge maintenance job once, for end-to-end recovery scenarios.
 */
export async function purgeOrganizationForTest(
  organizationId: string,
  runtime = getDefaultApiServiceRuntime(),
): Promise<{ claimed: number; failed: number; purged: number }> {
  const now = new Date();
  await runtime.db
    .update(organizationBilling)
    .set({ status: "disabled", purgeAfter: new Date(now.getTime() - 1) })
    .where(eq(organizationBilling.organizationId, organizationId));
  return runOrganizationPurgeMaintenance(runtime, {
    now,
    organizationIds: [organizationId],
  });
}

/**
 * Makes the API refuse an organization's sync writes for payment, until the
 * returned function puts its billing back as it was.
 */
export async function lapseOrganizationBillingForTest(
  organizationId: string,
  runtime = getDefaultApiServiceRuntime(),
): Promise<() => Promise<void>> {
  const target = eq(organizationBilling.organizationId, organizationId);
  const [before] = await runtime.db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(target);
  if (!before) throw new Error("The organization has no billing to lapse");
  const setStatus = async (status: typeof before.status) => {
    await runtime.db.update(organizationBilling).set({ status }).where(target);
  };
  await setStatus("disabled");
  return () => setStatus(before.status);
}
