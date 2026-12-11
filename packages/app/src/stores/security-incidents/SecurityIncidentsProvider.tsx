import type { SecurityIncident } from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import {
  getLatestSecurityIncidentDetection,
  listUnacknowledgedSecurityIncidents,
  loadSecurityIncidentAcknowledgement,
  saveSecurityIncidentAcknowledgement,
} from "./securityIncidentAcknowledgement";
import type { SecurityIncidentsState } from "./securityIncidentsState";
import { useSecurityIncidentsLedger } from "./useSecurityIncidentsLedger";

interface SecurityIncidentsContextValue {
  readonly acknowledge: () => void;
  readonly acknowledgedThrough: number | null;
  readonly ledger: SecurityIncidentsState;
}

const SecurityIncidentsContext =
  createContext<SecurityIncidentsContextValue | null>(null);

interface Acknowledgement {
  readonly scopeId: string | null;
  readonly through: number | null;
}

function readAcknowledgement(scopeId: string | null): Acknowledgement {
  return {
    scopeId,
    through: scopeId ? loadSecurityIncidentAcknowledgement(scopeId) : null,
  };
}

/**
 * Reads the active identity's security-incident ledger once for the whole
 * runtime, so the System Monitor, the pane alert, and the banners on affected
 * items share one read and one subscription. It also keeps when that identity
 * last dismissed the pane alert.
 */
export function SecurityIncidentsProvider({ children }: PropsWithChildren) {
  const ledger = useSecurityIncidentsLedger();
  const scopeId = useTearleadsRuntime().crypto.signingFingerprint ?? null;
  const [acknowledgement, setAcknowledgement] = useState(() =>
    readAcknowledgement(scopeId),
  );
  // Another identity keeps its own dismissal; read it as the scope changes.
  const current =
    acknowledgement.scopeId === scopeId
      ? acknowledgement
      : readAcknowledgement(scopeId);
  if (current !== acknowledgement) setAcknowledgement(current);

  const acknowledge = useCallback(() => {
    if (!scopeId || ledger.status !== "ready") return;
    const latest = getLatestSecurityIncidentDetection(ledger.incidents);
    if (latest === null) return;
    saveSecurityIncidentAcknowledgement(scopeId, latest);
    setAcknowledgement({ scopeId, through: latest });
  }, [ledger, scopeId]);

  const value = useMemo(
    () => ({ acknowledge, acknowledgedThrough: current.through, ledger }),
    [acknowledge, current.through, ledger],
  );
  return (
    <SecurityIncidentsContext.Provider value={value}>
      {children}
    </SecurityIncidentsContext.Provider>
  );
}

function useSecurityIncidentsContext(): SecurityIncidentsContextValue {
  const context = useContext(SecurityIncidentsContext);
  if (!context) {
    throw new Error(
      "Security incidents must be read within a SecurityIncidentsProvider.",
    );
  }
  return context;
}

/** The active identity's security-incident ledger, newest first. */
export function useSecurityIncidents(): SecurityIncidentsState {
  return useSecurityIncidentsContext().ledger;
}

/**
 * The ledger, or null outside the app runtime. For views that also render on
 * their own, such as Explorer's item details, which then show no incidents.
 */
export function useOptionalSecurityIncidents(): SecurityIncidentsState | null {
  return useContext(SecurityIncidentsContext)?.ledger ?? null;
}

export interface SecurityIncidentAlert {
  /** Dismisses every incident detected so far. */
  readonly acknowledge: () => void;
  /** Incidents detected since the last dismissal, newest first. */
  readonly incidents: ReadonlyArray<SecurityIncident>;
}

/** The incidents the pane alert raises until the user dismisses them. */
export function useSecurityIncidentAlert(): SecurityIncidentAlert {
  const { acknowledge, acknowledgedThrough, ledger } =
    useSecurityIncidentsContext();
  const incidents = useMemo(
    () =>
      ledger.status === "ready"
        ? listUnacknowledgedSecurityIncidents(
            ledger.incidents,
            acknowledgedThrough,
          )
        : [],
    [acknowledgedThrough, ledger],
  );
  return { acknowledge, incidents };
}
