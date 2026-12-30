export interface EngineLiveSyncConfigKey {
  readonly apiOrigin: string;
  readonly appKind: string;
  readonly deviceId: string;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string;
}

export interface EngineLiveSyncTarget extends EngineLiveSyncConfigKey {
  readonly authToken: string;
  readonly credentialsFingerprint: string | null;
  readonly online: boolean;
  readonly organizationId: string;
  /** The host app is in the background, where the OS withholds the network. */
  readonly suspended: boolean;
}

/** Which credentials the engine was given, by their fingerprint. */
export type LiveSyncCredentials =
  | { readonly status: "none" }
  /** They were sent. The tries before that failed are counted. */
  | {
      readonly failedAttempts: number;
      readonly fingerprint: string;
      readonly status: "sent";
    }
  /** The engine could not take them. They are sent again after a while. */
  | {
      readonly failedAttempts: number;
      readonly fingerprint: string;
      readonly status: "waiting";
    }
  /** The device was removed, so only other credentials are worth a try. */
  | { readonly fingerprint: string; readonly status: "refused" };

export type EngineLiveSyncState =
  | {
      readonly generation: number;
      readonly status: "stopped";
    }
  | {
      readonly generation: number;
      readonly pendingTarget: EngineLiveSyncTarget | null;
      readonly retryAttempt: number;
      readonly startedConfig: EngineLiveSyncConfigKey;
      readonly status: "starting";
      readonly target: EngineLiveSyncTarget;
    }
  | {
      readonly generation: number;
      readonly retryAttempt: number;
      readonly status: "retrying";
      readonly target: EngineLiveSyncTarget;
    }
  | {
      readonly config: EngineLiveSyncConfigKey;
      readonly credentials: LiveSyncCredentials;
      readonly generation: number;
      readonly online: boolean;
      readonly sessionToken: string;
      readonly status: "active";
    };

export type EngineLiveSyncEvent =
  | { readonly type: "client-changed" }
  /** Another engine serves the same client. It was never asked to sync. */
  | { readonly type: "engine-restarted" }
  | {
      readonly target: EngineLiveSyncTarget | null;
      readonly type: "inputs-changed";
    }
  | {
      readonly generation: number;
      /** Whether sync was started online. */
      readonly online: boolean;
      readonly type: "start-succeeded";
    }
  | {
      readonly baseRetryDelayMs?: number | undefined;
      readonly generation: number;
      readonly type: "start-failed";
    }
  | { readonly generation: number; readonly type: "retry-start" }
  | {
      readonly baseRetryDelayMs?: number | undefined;
      readonly credentialsFingerprint: string;
      readonly generation: number;
      /** The engine knows that this device was removed from the account. */
      readonly isDeviceRemoved: boolean;
      readonly type: "credentials-install-failed";
    }
  | {
      /** The credentials that this retry was set up for. */
      readonly credentialsFingerprint: string;
      readonly generation: number;
      readonly target: EngineLiveSyncTarget | null;
      readonly type: "credentials-retry-due";
    };

export type EngineLiveSyncEffect =
  | {
      readonly generation: number;
      readonly target: EngineLiveSyncTarget;
      readonly type: "start";
    }
  | {
      readonly delayMs: number;
      readonly generation: number;
      readonly type: "schedule-retry";
    }
  | {
      readonly credentialsFingerprint: string;
      readonly delayMs: number;
      readonly generation: number;
      readonly type: "schedule-credentials-retry";
    }
  | { readonly generation: number; readonly type: "report-device-removed" }
  | {
      readonly generation: number;
      readonly target: EngineLiveSyncTarget;
      readonly type: "set-session";
    }
  | {
      readonly generation: number;
      readonly target: EngineLiveSyncTarget;
      readonly type: "install-credentials";
    }
  | {
      /**
       * Let remote workflows already in flight finish first. Going offline
       * cancels them, which a suspended app need not do: its network still
       * works for a moment.
       */
      readonly afterWorkflows: boolean;
      readonly generation: number;
      readonly online: boolean;
      readonly type: "set-online";
    }
  | { readonly generation: number; readonly type: "logout" };

export interface EngineLiveSyncTransition {
  readonly effects: ReadonlyArray<EngineLiveSyncEffect>;
  readonly state: EngineLiveSyncState;
}
