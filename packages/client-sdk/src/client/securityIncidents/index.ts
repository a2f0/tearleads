import {
  compareCanonicalStrings,
  isKeyingVerificationCode,
  type KeyingVerificationError,
  toFingerprint,
} from "@tearleads/crypto";
import { createListenerSet } from "../../data/shared/listenerSet";
import {
  isKeyingVerificationError,
  type SecurityIncident,
  type SecurityIncidentContext,
  type SecurityIncidentObjectKind,
  type SecurityIncidentRecordingStatus,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import type { Database } from "../runtime/database";

export type { SecurityIncident, SecurityIncidentObjectKind };

export type SecurityIncidentListener = (incident: SecurityIncident) => void;

const MAX_RETAINED_SECURITY_INCIDENTS = 100;
const MAX_EVIDENCE_HASH_COUNT = 32;
const MAX_EVIDENCE_HASH_KEY_LENGTH = 64;
const MAX_EVIDENCE_HASH_VALUE_LENGTH = 256;
const MAX_INCIDENT_IDENTIFIER_LENGTH = 256;
const MAX_INCIDENT_OPERATION_LENGTH = 128;

export interface SecurityIncidents {
  /** Returns null while the local database is unavailable. */
  list(): Promise<ReadonlyArray<SecurityIncident> | null>;
  /**
   * Record a terminal verification failure the host detected itself. The
   * report is redacted and coalesced in memory for the current scope; durable
   * incident persistence lives in the Rust engine.
   */
  record(
    error: KeyingVerificationError,
    context: SecurityIncidentContext,
  ): Promise<SecurityIncidentRecordingStatus>;
  subscribe(listener: SecurityIncidentListener): () => void;
}

interface SecurityIncidentServiceOptions {
  readonly database: Database;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly onIncident?: SecurityIncidentListener | undefined;
  readonly trustDomain: string | null;
}

interface SecurityIncidentServiceResult {
  readonly dispose: () => void;
  readonly incidents: SecurityIncidents;
  readonly report: SecurityIncidentReporter;
  readonly retireScope: () => void;
}

function verificationCode(error: unknown): SecurityIncident["code"] | null {
  if (!isKeyingVerificationError(error)) return null;
  const code = Reflect.get(error, "code");
  return isKeyingVerificationCode(code)
    ? code
    : "unrecognized_verification_code";
}

function boundIncidentText(value: string, maxLength: number): string {
  return value.slice(0, maxLength);
}

function boundNullableIncidentText(value: string | null): string | null {
  return value === null
    ? null
    : boundIncidentText(value, MAX_INCIDENT_IDENTIFIER_LENGTH);
}

function redactIncidentContext(
  context: SecurityIncidentContext,
): SecurityIncidentContext {
  return {
    evidenceHashes: Object.fromEntries(
      Object.entries(context.evidenceHashes ?? {})
        .filter(
          ([key, value]) =>
            key.length > 0 &&
            key.length <= MAX_EVIDENCE_HASH_KEY_LENGTH &&
            value.length <= MAX_EVIDENCE_HASH_VALUE_LENGTH,
        )
        .sort(([left], [right]) => compareCanonicalStrings(left, right))
        .slice(0, MAX_EVIDENCE_HASH_COUNT),
    ),
    objectId: boundNullableIncidentText(context.objectId),
    objectKind: context.objectKind,
    operation: boundIncidentText(
      context.operation,
      MAX_INCIDENT_OPERATION_LENGTH,
    ),
    organizationId: boundNullableIncidentText(context.organizationId ?? null),
  };
}

function incidentIdentityKey(
  trustDomain: string | null,
  code: SecurityIncident["code"],
  context: SecurityIncidentContext,
): string {
  return JSON.stringify([
    trustDomain,
    code,
    context.operation,
    context.objectKind,
    context.objectId,
    context.organizationId ?? null,
    context.evidenceHashes ?? {},
  ]);
}

function computeIncidentId(key: string): Promise<string> {
  return toFingerprint(new TextEncoder().encode(key));
}

function upsertIncident(
  incidentsByKey: Map<string, SecurityIncident>,
  options: SecurityIncidentServiceOptions,
  code: SecurityIncident["code"],
  redacted: ReturnType<typeof redactIncidentContext>,
  key: string,
  id: string,
): SecurityIncident | null {
  const now = new Date().toISOString();
  const existing = incidentsByKey.get(key);
  if (existing) {
    const updated: SecurityIncident = {
      ...existing,
      lastDetectedAt: now,
      occurrenceCount: existing.occurrenceCount + 1,
    };
    incidentsByKey.set(key, updated);
    return updated;
  }
  if (incidentsByKey.size >= MAX_RETAINED_SECURITY_INCIDENTS) {
    options.logError(
      "Security incident was dropped by the local retention limit",
    );
    return null;
  }
  const created: SecurityIncident = {
    code,
    detectedAt: now,
    evidenceHashes: redacted.evidenceHashes ?? {},
    id,
    lastDetectedAt: now,
    objectId: redacted.objectId,
    objectKind: redacted.objectKind,
    occurrenceCount: 1,
    operation: redacted.operation,
    organizationId: redacted.organizationId ?? null,
    trustDomain: options.trustDomain,
  };
  incidentsByKey.set(key, created);
  return created;
}

export function createSecurityIncidentService(
  options: SecurityIncidentServiceOptions,
): SecurityIncidentServiceResult {
  const listeners = createListenerSet<[SecurityIncident]>();
  const recordedErrors = new WeakMap<object, SecurityIncidentRecordingStatus>();
  const incidentsByKey = new Map<string, SecurityIncident>();
  let disposed = false;
  let scopeGeneration = 0;

  const notify = (incident: SecurityIncident): void => {
    if (disposed) return;
    listeners.notify(incident);
    try {
      options.onIncident?.(incident);
    } catch (callbackError) {
      options.logError("Security incident callback failed", callbackError);
    }
  };

  const commitIncident = (
    error: object,
    code: SecurityIncident["code"],
    redacted: ReturnType<typeof redactIncidentContext>,
    key: string,
    id: string,
    generation: number,
  ): SecurityIncidentRecordingStatus => {
    if (disposed || generation !== scopeGeneration) {
      return "failed";
    }
    const alreadyRecorded = recordedErrors.get(error);
    if (alreadyRecorded) return alreadyRecorded;
    if (code === "unrecognized_verification_code") {
      options.logError(
        "Security incident used the fallback code because its verification code is unrecognized",
      );
    }
    const incident = upsertIncident(
      incidentsByKey,
      options,
      code,
      redacted,
      key,
      id,
    );
    if (!incident) return "failed";
    recordedErrors.set(error, "recorded");
    notify(incident);
    return "recorded";
  };

  const record = async (
    error: unknown,
    context: SecurityIncidentContext,
  ): Promise<SecurityIncidentRecordingStatus> => {
    if (disposed || typeof error !== "object" || error === null) {
      return "failed";
    }
    const recorded = recordedErrors.get(error);
    if (recorded) return recorded;
    const code = verificationCode(error);
    if (!code) return "failed";
    const generation = scopeGeneration;
    const redacted = redactIncidentContext(context);
    const key = incidentIdentityKey(options.trustDomain, code, redacted);
    const id = await computeIncidentId(key);
    return commitIncident(error, code, redacted, key, id, generation);
  };

  const report: SecurityIncidentReporter = async (error, context) => {
    await record(error, context);
  };

  return {
    dispose: () => {
      disposed = true;
      scopeGeneration += 1;
      incidentsByKey.clear();
    },
    incidents: {
      async list() {
        return [...incidentsByKey.values()];
      },
      record,
      subscribe: listeners.subscribe,
    },
    report,
    retireScope: () => {
      scopeGeneration += 1;
      incidentsByKey.clear();
    },
  };
}
