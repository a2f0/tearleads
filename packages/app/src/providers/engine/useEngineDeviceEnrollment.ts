import type { EngineClient } from "@tearleads/client-sdk";
import { resolveCanonicalApiOrigin } from "@tearleads/client-sdk/engine-workflows";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { useEffect, useState } from "react";
import { subscribeEngineSliceUpdates } from "./useEngineSlice";

export interface EngineDeviceEnrollmentState {
  readonly enrollment: EngineDeviceEnrollmentSummary | null;
  readonly loaded: boolean;
}

interface ScopedEnrollmentState extends EngineDeviceEnrollmentState {
  readonly scopeKey: string | null;
}

const EMPTY_SCOPED_STATE: ScopedEnrollmentState = {
  enrollment: null,
  loaded: false,
  scopeKey: null,
};

function enrollmentEqual(
  a: EngineDeviceEnrollmentSummary | null,
  b: EngineDeviceEnrollmentSummary | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.identityTrustDomain === b.identityTrustDomain &&
    a.userId === b.userId &&
    a.status === b.status &&
    a.deviceId === b.deviceId &&
    a.chainVersion === b.chainVersion &&
    a.chainStateHash === b.chainStateHash &&
    a.keyEpochCount === b.keyEpochCount &&
    a.contactsSystemSlotV2 === b.contactsSystemSlotV2 &&
    a.updatedAt === b.updatedAt
  );
}

/**
 * Reads public enrolled-device metadata (`deviceId`, `status`, `keyEpochCount`,
 * `contactsSystemSlotV2`) from the active Rust {@link EngineClient} and
 * refreshes automatically whenever the `"runtime"` slice invalidates.
 */
export function useEngineDeviceEnrollment(input: {
  readonly apiBaseUrl: string | null | undefined;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly userId: string | null | undefined;
}): EngineDeviceEnrollmentState {
  const { apiBaseUrl, enabled, engineClient, userId } = input;
  const apiOrigin = apiBaseUrl ? resolveCanonicalApiOrigin(apiBaseUrl) : null;
  const active = Boolean(enabled && engineClient && apiOrigin && userId);
  const scopeKey =
    active && apiOrigin && userId ? `${apiOrigin}|${userId}` : null;
  const [scoped, setScoped] =
    useState<ScopedEnrollmentState>(EMPTY_SCOPED_STATE);

  useEffect(() => {
    if (!active || !engineClient || !apiOrigin || !userId || !scopeKey) {
      return undefined;
    }
    let cancelled = false;
    let requestTag = 0;

    const load = () => {
      const tag = ++requestTag;
      void engineClient
        .dispatch({
          identityTrustDomain: apiOrigin,
          method: "getDeviceEnrollment",
          userId,
        })
        .then((res) => {
          if (cancelled || tag !== requestTag) return;
          const next = res.kind === "deviceEnrollment" ? res.enrollment : null;
          setScoped((prev) =>
            prev.scopeKey === scopeKey &&
            prev.loaded &&
            enrollmentEqual(prev.enrollment, next)
              ? prev
              : { enrollment: next, loaded: true, scopeKey },
          );
        })
        .catch(() => {
          if (cancelled || tag !== requestTag) return;
          setScoped((prev) =>
            prev.scopeKey === scopeKey &&
            prev.loaded &&
            prev.enrollment === null
              ? prev
              : { enrollment: null, loaded: true, scopeKey },
          );
        });
    };

    load();
    const unsubscribe = subscribeEngineSliceUpdates(
      engineClient,
      "runtime",
      load,
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [active, apiOrigin, engineClient, scopeKey, userId]);

  if (!scopeKey) {
    return { enrollment: null, loaded: true };
  }
  if (scoped.scopeKey !== scopeKey) {
    return { enrollment: null, loaded: false };
  }
  return { enrollment: scoped.enrollment, loaded: scoped.loaded };
}
