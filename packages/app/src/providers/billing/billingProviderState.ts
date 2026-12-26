import type { OrganizationBilling } from "@tearleads/client-sdk";

/** Stable billing snapshot shared via context; the derived view lives in the hook. */
export interface OrganizationBillingContextValue {
  readonly billing: OrganizationBilling | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  /** Start the free trial (admin-only server-side); returns whether it succeeded. */
  readonly startTrial: () => Promise<boolean>;
}

export type BillingLogError = (
  message: string | Error,
  cause?: unknown,
) => void;

/** The billing methods this provider needs from the SDK facade. */
export interface BillingClient {
  /** Connectivity, so an offline read failure is not reported as a defect. */
  readonly network: { readonly online: boolean };
  readonly organizations: {
    readonly loadBilling: () => Promise<OrganizationBilling | null>;
    readonly startTrial: () => Promise<OrganizationBilling | null>;
  };
}

export interface ScopedBillingState {
  readonly organizationId: string | null;
  readonly billing: OrganizationBilling | null;
  readonly blockVersion: number;
  readonly loading: boolean;
  readonly error: string | null;
}

export function emptyBillingState(
  organizationId: string | null,
): ScopedBillingState {
  return {
    organizationId,
    billing: null,
    blockVersion: 0,
    loading: organizationId !== null,
    error: null,
  };
}

export interface BillingRequestGuard {
  readonly activeOrganizationIdRef: {
    readonly current: string | null;
  };
  readonly billingMutationVersionRef: {
    current: number;
  };
  readonly readRequestIdRef: {
    current: number;
  };
  readonly scopeGenerationRef: {
    current: number;
  };
  readonly trialRequestIdRef: {
    current: number;
  };
}

export interface BillingReadRequest {
  readonly billingMutationVersion: number;
  readonly organizationId: string;
  readonly requestId: number;
  readonly scopeGeneration: number;
}

function organizationScopeIsCurrent(
  guard: BillingRequestGuard,
  organizationId: string,
  scopeGeneration: number,
): boolean {
  return (
    guard.activeOrganizationIdRef.current === organizationId &&
    guard.scopeGenerationRef.current === scopeGeneration
  );
}

export function readRequestIsCurrent(
  guard: BillingRequestGuard,
  request: BillingReadRequest,
): boolean {
  return (
    organizationScopeIsCurrent(
      guard,
      request.organizationId,
      request.scopeGeneration,
    ) &&
    guard.readRequestIdRef.current === request.requestId &&
    guard.billingMutationVersionRef.current === request.billingMutationVersion
  );
}

export function trialRequestIsCurrent(
  guard: BillingRequestGuard,
  organizationId: string,
  scopeGeneration: number,
  trialRequestId: number,
): boolean {
  return (
    organizationScopeIsCurrent(guard, organizationId, scopeGeneration) &&
    guard.trialRequestIdRef.current === trialRequestId
  );
}

// Keeps the organization's billing (dropping another organization's) while
// setting the loading flag and error.
export function retainBillingState(
  organizationId: string,
  loading: boolean,
  error: string | null,
): (current: ScopedBillingState) => ScopedBillingState {
  return (current) => ({
    organizationId,
    billing: current.organizationId === organizationId ? current.billing : null,
    blockVersion:
      current.organizationId === organizationId ? current.blockVersion : 0,
    loading,
    error,
  });
}
