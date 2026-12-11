import {
  compareCanonicalStrings,
  isKeyingVerificationCode,
  type KeyingVerificationError,
} from "@tearleads/crypto";
import {
  appendSecurityIncident,
  listSecurityIncidents,
} from "../../data/persistence/securityIncidentPersistence";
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
import {
  INITIAL_SECURITY_INCIDENT_SINK_STATE,
  type SecurityIncidentSinkEvent,
  type SecurityIncidentSinkState,
  transitionSecurityIncidentSink,
} from "./securityIncidentSinkState";

export type { SecurityIncident, SecurityIncidentObjectKind };

export type SecurityIncidentListener = (incident: SecurityIncident) => void;

const MAX_BUFFERED_SECURITY_INCIDENTS = 100;
const MAX_EVIDENCE_HASH_COUNT = 32;
const MAX_EVIDENCE_HASH_KEY_LENGTH = 64;
const MAX_EVIDENCE_HASH_VALUE_LENGTH = 256;
const MAX_INCIDENT_IDENTIFIER_LENGTH = 256;
const MAX_INCIDENT_OPERATION_LENGTH = 128;
const SECURITY_INCIDENT_RETRY_DELAY_MS = 250;
const SECURITY_INCIDENT_MAX_RETRY_DELAY_MS = 30_000;

export interface SecurityIncidents {
  /** Returns null while the local database is unavailable. */
  list(): Promise<ReadonlyArray<SecurityIncident> | null>;
  /**
   * Durably record a terminal verification failure the host detected itself,
   * such as conflicting purge proofs found while merging a local backup. The
   * report is redacted, coalesced, retained, and buffered exactly like an
   * SDK-detected incident; one error instance is recorded at most once, and
   * repeats of it resolve with the status of the first report.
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
  /** Ends recording for good. */
  readonly dispose: () => void;
  readonly incidents: SecurityIncidents;
  readonly report: SecurityIncidentReporter;
  /**
   * Drops the current identity scope's pending work and keeps recording;
   * until another database opens, only to a database that is ready.
   */
  readonly retireScope: () => void;
}

function verificationCode(error: unknown): SecurityIncident["code"] | null {
  if (!isKeyingVerificationError(error)) return null;
  const code = Reflect.get(error, "code");
  return isKeyingVerificationCode(code)
    ? code
    : "unrecognized_verification_code";
}

interface RedactedIncident {
  readonly code: SecurityIncident["code"];
  readonly context: SecurityIncidentContext;
  readonly detectedAt: string;
  readonly lastDetectedAt: string;
  readonly occurrenceCount: number;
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
        // Code-unit order: the retained keys feed the incident id hash, so
        // truncation must pick the same keys on every runtime and locale.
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

function redactedIncidentKey(incident: RedactedIncident): string {
  return JSON.stringify([
    incident.code,
    incident.context.operation,
    incident.context.objectKind,
    incident.context.objectId,
    incident.context.organizationId ?? null,
    incident.context.evidenceHashes,
  ]);
}

type SecurityIncidentListeners = ReturnType<
  typeof createListenerSet<[SecurityIncident]>
>;

class SecurityIncidentSink {
  private readonly bufferedIncidents = new Map<string, RedactedIncident>();
  private flushPromise: Promise<boolean> | null = null;
  private retryDelayMs = SECURITY_INCIDENT_RETRY_DELAY_MS;
  private retryTimeout: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribeDatabase: () => void;
  private state: SecurityIncidentSinkState =
    INITIAL_SECURITY_INCIDENT_SINK_STATE;

  constructor(
    private readonly options: SecurityIncidentServiceOptions,
    private readonly listeners: SecurityIncidentListeners,
  ) {
    this.unsubscribeDatabase = options.database.subscribe(() => {
      const execSql = options.database.execSql;
      if (options.database.status === "ready" && execSql) {
        this.dispatch({ execSql, type: "database-ready" });
      }
      void this.flush();
    });
  }

  private get disposed(): boolean {
    return this.state.status === "disposed";
  }

  dispose(): void {
    this.dispatch({ type: "dispose" });
    this.unsubscribeDatabase();
    this.dropPendingWork();
  }

  /**
   * Ends the identity scope incidents were being reported for. Its buffered
   * incidents, pending retry, and in-flight flush are dropped, and until
   * another database opens nothing is buffered, so no incident reported for it
   * lands in the next identity's database. The host keeps one SDK across
   * identity changes, so this is what the SDK's own dispose calls; `dispose`
   * ends recording for good.
   */
  retireScope(): void {
    const { database } = this.options;
    this.dispatch({
      execSql: database.status === "ready" ? database.execSql : null,
      type: "retire",
    });
    this.dropPendingWork();
  }

  async persist(
    code: SecurityIncident["code"],
    context: SecurityIncidentContext,
  ): Promise<SecurityIncidentRecordingStatus> {
    const { scope, status } = this.state;
    if (status === "disposed") return "failed";
    const detectedAt = new Date().toISOString();
    const incident: RedactedIncident = {
      code,
      context: redactIncidentContext(context),
      detectedAt,
      lastDetectedAt: detectedAt,
      occurrenceCount: 1,
    };
    const execSql = this.options.database.execSql;
    if (this.options.database.status !== "ready" || !execSql) {
      return this.bufferStatus(incident, scope);
    }

    try {
      const persisted = await this.append(execSql, incident);
      // Written, but for a scope that has since retired: tell no listener.
      if (scope !== this.state.scope) return persisted ? "recorded" : "failed";
      if (this.bufferedIncidents.size === 0) this.resetFlushRetry();
      if (!persisted) {
        this.options.logError(
          "Security incident was dropped by the local retention limit",
        );
        return "failed";
      }
      this.notify(persisted);
      return "recorded";
    } catch (persistenceError) {
      const recordingStatus = this.bufferStatus(incident, scope);
      if (recordingStatus === "buffered") this.scheduleFlushRetry();
      this.options.logError(
        "Security incident could not be persisted",
        persistenceError,
      );
      return recordingStatus;
    }
  }

  private bufferStatus(
    incident: RedactedIncident,
    scope: number,
  ): SecurityIncidentRecordingStatus {
    return this.buffer(incident, scope) ? "buffered" : "failed";
  }

  async flush(): Promise<void> {
    if (this.disposed) return;
    for (;;) {
      const activeFlush = this.flushPromise ?? this.startFlushBatch();
      if (!activeFlush) return;
      const succeeded = await activeFlush;
      if (succeeded) this.resetFlushRetry();
      if (this.flushPromise && this.flushPromise !== activeFlush) continue;
      if (this.flushPromise === activeFlush) this.flushPromise = null;
      if (
        !succeeded ||
        this.bufferedIncidents.size === 0 ||
        this.options.database.status !== "ready"
      ) {
        return;
      }
    }
  }

  private startFlushBatch(): Promise<boolean> | null {
    const execSql = this.options.database.execSql;
    if (this.options.database.status !== "ready" || !execSql) return null;

    const pending = [...this.bufferedIncidents.values()];
    if (pending.length === 0) return null;
    this.bufferedIncidents.clear();
    const flush = this.flushPending(execSql, pending);
    this.flushPromise = flush;
    return flush;
  }

  private append(
    execSql: NonNullable<Database["execSql"]>,
    incident: RedactedIncident,
  ): Promise<SecurityIncident | null> {
    return appendSecurityIncident(execSql, {
      code: incident.code,
      detectedAt: incident.detectedAt,
      evidenceHashes: incident.context.evidenceHashes,
      lastDetectedAt: incident.lastDetectedAt,
      objectId: incident.context.objectId,
      objectKind: incident.context.objectKind,
      occurrenceCount: incident.occurrenceCount,
      operation: incident.context.operation,
      organizationId: incident.context.organizationId,
      trustDomain: this.options.trustDomain,
    });
  }

  private buffer(incident: RedactedIncident, scope: number): boolean {
    // Only an active sink buffers, and only for its current scope: a retired
    // scope's incident would be flushed into the next identity's database.
    if (scope !== this.state.scope) return false;
    if (this.state.status === "retired") {
      this.options.logError(
        "Security incident was dropped because no database is open for its identity",
      );
    }
    if (this.state.status !== "active") return false;
    const key = redactedIncidentKey(incident);
    const existing = this.bufferedIncidents.get(key);
    if (existing) {
      this.bufferedIncidents.set(key, {
        ...existing,
        lastDetectedAt: incident.lastDetectedAt,
        occurrenceCount: existing.occurrenceCount + incident.occurrenceCount,
      });
      return true;
    }
    if (this.bufferedIncidents.size >= MAX_BUFFERED_SECURITY_INCIDENTS) {
      this.options.logError(
        "Security incident could not be buffered because the startup buffer is full",
      );
      return false;
    }
    this.bufferedIncidents.set(key, incident);
    return true;
  }

  private async flushPending(
    execSql: NonNullable<Database["execSql"]>,
    pending: ReadonlyArray<RedactedIncident>,
  ): Promise<boolean> {
    const { scope } = this.state;
    let succeeded = true;
    for (const incident of pending) {
      // A retired scope's remaining incidents go with it.
      if (scope !== this.state.scope) return false;
      try {
        const persisted = await this.append(execSql, incident);
        if (persisted && scope === this.state.scope) this.notify(persisted);
      } catch (persistenceError) {
        succeeded = false;
        if (this.buffer(incident, scope)) this.scheduleFlushRetry();
        this.options.logError(
          "Buffered security incident could not be persisted",
          persistenceError,
        );
      }
    }
    return succeeded;
  }

  private notify(incident: SecurityIncident): void {
    if (this.disposed) return;
    this.listeners.notify(incident);
    try {
      this.options.onIncident?.(incident);
    } catch (callbackError) {
      this.options.logError("Security incident callback failed", callbackError);
    }
  }

  private scheduleFlushRetry(): void {
    if (this.disposed || this.retryTimeout) return;
    const retryDelayMs = this.retryDelayMs;
    this.retryDelayMs = Math.min(
      this.retryDelayMs * 2,
      SECURITY_INCIDENT_MAX_RETRY_DELAY_MS,
    );
    this.retryTimeout = setTimeout(() => {
      this.retryTimeout = null;
      if (this.disposed) return;
      void this.flush();
    }, retryDelayMs);
  }

  private dispatch(event: SecurityIncidentSinkEvent): void {
    this.state = transitionSecurityIncidentSink(this.state, event);
  }

  private dropPendingWork(): void {
    this.flushPromise = null;
    this.bufferedIncidents.clear();
    this.resetFlushRetry();
  }

  private resetFlushRetry(): void {
    this.retryDelayMs = SECURITY_INCIDENT_RETRY_DELAY_MS;
    if (!this.retryTimeout) return;
    clearTimeout(this.retryTimeout);
    this.retryTimeout = null;
  }
}

export function createSecurityIncidentService(
  options: SecurityIncidentServiceOptions,
): SecurityIncidentServiceResult {
  const listeners = createListenerSet<[SecurityIncident]>();
  const recordedErrors = new WeakMap<object, SecurityIncidentRecordingStatus>();
  const incidentReports = new WeakMap<
    object,
    Promise<SecurityIncidentRecordingStatus>
  >();
  const sink = new SecurityIncidentSink(options, listeners);

  const persistIncident = async (
    error: unknown,
    context: SecurityIncidentContext,
  ): Promise<SecurityIncidentRecordingStatus> => {
    const code = verificationCode(error);
    if (!code) {
      return "failed";
    }
    if (code === "unrecognized_verification_code") {
      options.logError(
        "Security incident used the fallback code because its verification code is unrecognized",
      );
    }

    return sink.persist(code, context);
  };

  const record = async (
    error: unknown,
    context: SecurityIncidentContext,
  ): Promise<SecurityIncidentRecordingStatus> => {
    if (typeof error !== "object" || error === null) {
      return "failed";
    }
    const recorded = recordedErrors.get(error);
    if (recorded) return recorded;
    const inFlight = incidentReports.get(error);
    if (inFlight) return inFlight;
    const pending = persistIncident(error, context)
      .then((status) => {
        if (status !== "failed") recordedErrors.set(error, status);
        return status;
      })
      .finally(() => {
        incidentReports.delete(error);
      });
    incidentReports.set(error, pending);
    return pending;
  };
  const report: SecurityIncidentReporter = async (error, context) => {
    await record(error, context);
  };

  return {
    dispose: () => sink.dispose(),
    retireScope: () => sink.retireScope(),
    incidents: {
      async list() {
        await sink.flush();
        const execSql = options.database.execSql;
        return options.database.status === "ready" && execSql
          ? listSecurityIncidents(execSql, options.trustDomain)
          : null;
      },
      record,
      subscribe: listeners.subscribe,
    },
    report,
  };
}
