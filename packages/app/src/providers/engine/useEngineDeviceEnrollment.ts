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
  readonly apiOrigin: string | null;
  readonly engineClient: EngineClient | null;
  readonly scopeKey: string | null;
}

const EMPTY_SCOPED_STATE: ScopedEnrollmentState = {
  apiOrigin: null,
  engineClient: null,
  enrollment: null,
  loaded: false,
  scopeKey: null,
};

const ENROLLMENT_COMPARE_KEYS: ReadonlyArray<
  keyof EngineDeviceEnrollmentSummary
> = [
  "identityTrustDomain",
  "userId",
  "status",
  "deviceId",
  "chainVersion",
  "chainStateHash",
  "keyEpochCount",
  "contactsSystemSlotV2",
  "updatedAt",
];

function enrollmentEqual(
  a: EngineDeviceEnrollmentSummary | null,
  b: EngineDeviceEnrollmentSummary | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return ENROLLMENT_COMPARE_KEYS.every((key) => a[key] === b[key]);
}

function canReuseScopedEnrollment(
  scoped: ScopedEnrollmentState,
  target: {
    readonly apiOrigin: string | null;
    readonly effectiveUserId: string | null;
    readonly engineClient: EngineClient | null;
    readonly scopeKey: string;
  },
): boolean {
  if (!scoped.loaded || scoped.engineClient !== target.engineClient) {
    return false;
  }
  if (scoped.scopeKey === target.scopeKey) {
    return true;
  }
  // Keep a record already loaded under the empty userId while session
  // restoration narrows the scope to that same user, so consumers do not flash
  // empty slots before the follow-up read completes.
  return (
    scoped.apiOrigin === target.apiOrigin &&
    scoped.scopeKey === `${target.apiOrigin}|` &&
    scoped.enrollment !== null &&
    scoped.enrollment.userId === target.effectiveUserId
  );
}

function applyEnrollmentAnswer(
  prev: ScopedEnrollmentState,
  next: EngineDeviceEnrollmentSummary | null,
  target: {
    readonly apiOrigin: string;
    readonly engineClient: EngineClient;
    readonly scopeKey: string;
  },
): ScopedEnrollmentState {
  const sameEnrollment = enrollmentEqual(prev.enrollment, next);
  if (
    prev.scopeKey === target.scopeKey &&
    prev.engineClient === target.engineClient &&
    prev.loaded &&
    sameEnrollment
  ) {
    return prev;
  }
  return {
    apiOrigin: target.apiOrigin,
    engineClient: target.engineClient,
    enrollment: sameEnrollment ? prev.enrollment : next,
    loaded: true,
    scopeKey: target.scopeKey,
  };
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
      // What changes while reads are off goes unread, so future reads start anew.
      setScoped(EMPTY_SCOPED_STATE);
      return undefined;
    }
    const target = { apiOrigin, effectiveUserId, engineClient, scopeKey };
    // Drop any cached enrollment from a retired scope unless we are strictly
    // carrying an empty-userId read forward to its matching restored userId.
    setScoped((prev) =>
      canReuseScopedEnrollment(prev, target) ? prev : EMPTY_SCOPED_STATE,
    );
    // A read that fails says nothing about the device. Taken for an install
    // without one, a removed device would sign with the root key of the page.
    const { readAgain, stop } = startRetriedEngineRead({
      engineClient,
      onAnswer: (res) => {
        const next = res.kind === "deviceEnrollment" ? res.enrollment : null;
        setScoped((prev) => applyEnrollmentAnswer(prev, next, target));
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
    };
  }, [active, apiOrigin, effectiveUserId, engineClient, scopeKey]);

  if (!scopeKey) {
    return { enrollment: null, loaded: true };
  }
  const target = { apiOrigin, effectiveUserId, engineClient, scopeKey };
  return canReuseScopedEnrollment(scoped, target)
    ? { enrollment: scoped.enrollment, loaded: scoped.loaded }
    : { enrollment: null, loaded: false };
}
