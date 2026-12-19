import type { EngineClient } from "@tearleads/client-sdk";
import {
  isEngineLostError,
  resolveCanonicalApiOrigin,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { useEffect, useState } from "react";
import { subscribeEngineSliceUpdates } from "./useEngineSlice";

const FIRST_ENGINE_RETRY_MS = 250;
const MAX_ENGINE_RETRY_MS = 8_000;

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
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = FIRST_ENGINE_RETRY_MS;

    const load = () => {
      const tag = ++requestTag;
      clearTimeout(retryTimer);
      void engineClient
        .dispatch({
          identityTrustDomain: apiOrigin,
          method: "getDeviceEnrollment",
          userId,
        })
        .then((res) => {
          if (cancelled || tag !== requestTag) return;
          retryDelayMs = FIRST_ENGINE_RETRY_MS;
          const next = res.kind === "deviceEnrollment" ? res.enrollment : null;
          setScoped((prev) =>
            prev.scopeKey === scopeKey &&
            prev.loaded &&
            enrollmentEqual(prev.enrollment, next)
              ? prev
              : { enrollment: next, loaded: true, scopeKey },
          );
        })
        .catch((error: unknown) => {
          if (cancelled || tag !== requestTag) return;
          if (isEngineLostError(error)) {
            // This says nothing about the device. Taken for an install without
            // one, a removed device would sign with the root key of the page.
            retryTimer = setTimeout(load, retryDelayMs);
            retryDelayMs = Math.min(retryDelayMs * 2, MAX_ENGINE_RETRY_MS);
            return;
          }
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
    const unsubscribeRestart = engineClient.onEngineRestart?.(() => {
      retryDelayMs = FIRST_ENGINE_RETRY_MS;
      load();
    });
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      unsubscribe();
      unsubscribeRestart?.();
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
