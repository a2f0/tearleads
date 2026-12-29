import type { EngineClient } from "@tearleads/client-sdk";
import {
  resolveCanonicalApiOrigin,
  subscribeEngineSliceInvalidations,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { useEffect, useState } from "react";
import { startRetriedEngineRead } from "./retriedEngineRead";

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
  readonly allowAnyUser?: boolean | undefined;
  readonly apiBaseUrl: string | null | undefined;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly userId: string | null | undefined;
}): EngineDeviceEnrollmentState {
  const {
    allowAnyUser = false,
    apiBaseUrl,
    enabled,
    engineClient,
    userId,
  } = input;
  const apiOrigin = apiBaseUrl ? resolveCanonicalApiOrigin(apiBaseUrl) : null;
  const effectiveUserId = userId || (allowAnyUser ? "" : null);
  const active = Boolean(
    enabled && engineClient && apiOrigin && effectiveUserId !== null,
  );
  const scopeKey =
    active && apiOrigin && effectiveUserId !== null
      ? `${apiOrigin}|${effectiveUserId}`
      : null;
  const [scoped, setScoped] =
    useState<ScopedEnrollmentState>(EMPTY_SCOPED_STATE);

  useEffect(() => {
    if (
      !active ||
      !engineClient ||
      !apiOrigin ||
      effectiveUserId === null ||
      !scopeKey
    ) {
      return undefined;
    }
    // A read that fails says nothing about the device. Taken for an install
    // without one, a removed device would sign with the root key of the page.
    const { readAgain, stop } = startRetriedEngineRead({
      engineClient,
      onAnswer: (res) => {
        const next = res.kind === "deviceEnrollment" ? res.enrollment : null;
        setScoped((prev) =>
          prev.scopeKey === scopeKey &&
          prev.loaded &&
          enrollmentEqual(prev.enrollment, next)
            ? prev
            : { enrollment: next, loaded: true, scopeKey },
        );
      },
      read: () =>
        engineClient.dispatch({
          identityTrustDomain: apiOrigin,
          method: "getDeviceEnrollment",
          userId: effectiveUserId,
        }),
    });
    const unsubscribe = subscribeEngineSliceInvalidations(
      engineClient,
      ["runtime"],
      readAgain,
    );
    return () => {
      stop();
      unsubscribe();
      // What changes from now on goes unread, so the next reads start anew.
      setScoped(EMPTY_SCOPED_STATE);
    };
  }, [active, apiOrigin, effectiveUserId, engineClient, scopeKey]);

  if (!scopeKey) {
    return { enrollment: null, loaded: true };
  }
  if (scoped.scopeKey !== scopeKey) {
    return { enrollment: null, loaded: false };
  }
  return { enrollment: scoped.enrollment, loaded: scoped.loaded };
}
