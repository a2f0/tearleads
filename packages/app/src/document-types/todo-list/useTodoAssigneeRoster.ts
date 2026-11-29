import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useOrganizationReadModelDemand } from "../../providers/sdk/useOrganizationReadModelDemand";
import {
  getLocalRosterProfileDisplayNames,
  getRosterProfileBindingsByLocalId,
  getRosterProfileDocumentIds,
} from "../../stores/org-manager/rosterProfileDisplayNames";
import {
  deriveTodoAssigneeRoster,
  type TodoAssigneeRoster,
} from "./todoAssignees";

type OrganizationDirectory = OrganizationDirectoryAndGroups["directory"];

interface RosterLoad {
  readonly directory: OrganizationDirectory | null;
  readonly key: string;
  readonly names: ReadonlyMap<string, string>;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * The signed-in organization's roster as assignee options. The roster comes
 * from the locally projected directory, refreshed through the same
 * demand-scoped read-model catch-up Explorer uses; this hook never reconciles
 * with the server itself. Display names come from roster profile documents
 * already on this device, and only an organization admin is bound to them,
 * matching what Explorer's attribution shows.
 */
export function useTodoAssigneeRoster(
  currentUserId: string | null,
): TodoAssigneeRoster {
  const tearleads = useTearleads();
  const appData = useTearleadsRuntime();
  const demand = useOrganizationReadModelDemand({ appData, enabled: true });
  const { isAuthenticated, organizationId, userId } = appData.auth;
  // The loaded roster belongs to a scope, not a read-model revision: a
  // realtime revision reloads it in place, keeping the previous roster on
  // screen until the new one lands instead of dropping to "You" meanwhile.
  const scopeKey =
    isAuthenticated &&
    typeof organizationId === "string" &&
    typeof userId === "string" &&
    appData.infra.dbStatus === "ready"
      ? `${appData.state.domainScope.id}\0${organizationId}\0${userId}`
      : null;
  const projectionRef = useRef(demand.projection);
  projectionRef.current = demand.projection;
  const [load, setLoad] = useState<RosterLoad | null>(null);

  useEffect(() => {
    if (scopeKey === null || typeof organizationId !== "string") return;
    let cancelled = false;
    let sequence = 0;
    let unsubscribe: () => void = () => undefined;
    const reportFailure = (error: unknown) => {
      if (!cancelled) {
        tearleads.logError("Failed to load the to-do assignee roster", error);
      }
    };
    const projection =
      demand.revision > 0
        ? Promise.resolve(projectionRef.current)
        : tearleads.organizations.loadLocalDirectoryAndGroups();

    void projection
      .then((directoryAndGroups) => {
        if (cancelled) return;
        const directory =
          directoryAndGroups?.directory.organizationId === organizationId
            ? directoryAndGroups.directory
            : null;
        const bindings = directory?.currentUser.isOrgAdmin
          ? getRosterProfileBindingsByLocalId({
              organizationId,
              users: directory.users,
            })
          : new Map();
        const profileDocumentIds = getRosterProfileDocumentIds(bindings);
        const reload = async () => {
          const current = ++sequence;
          try {
            const names =
              bindings.size === 0
                ? NO_NAMES
                : getLocalRosterProfileDisplayNames({
                    documents: await tearleads.documents.list({
                      documentKind: "contact",
                    }),
                    profileBindingsByLocalId: bindings,
                  });
            if (!cancelled && current === sequence) {
              setLoad({ directory, key: scopeKey, names });
            }
          } catch (error) {
            reportFailure(error);
          }
        };
        if (profileDocumentIds.size > 0) {
          unsubscribe = tearleads.documents.subscribe((document) => {
            if (
              document.documentId &&
              profileDocumentIds.has(document.documentId)
            ) {
              void reload();
            }
          });
        }
        return reload();
      })
      .catch(reportFailure);

    return () => {
      cancelled = true;
      sequence += 1;
      unsubscribe();
    };
  }, [demand.revision, organizationId, scopeKey, tearleads]);

  const current = load?.key === scopeKey ? load : null;
  return useMemo(
    () =>
      deriveTodoAssigneeRoster({
        currentUserId,
        directory: current?.directory ?? null,
        displayNames: current?.names ?? NO_NAMES,
      }),
    [current, currentUserId],
  );
}
