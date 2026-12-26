import { registerPlugin } from "@capacitor/core";

export interface NativeBackgroundSyncStatus {
  readonly hasProfile: boolean;
  readonly lastScheduleError?: string;
  readonly pendingWriteCount: number;
  readonly phase: string;
}

/**
 * First-party Capacitor bridge exposing opt-in native background sync
 * (`BGTaskScheduler` + exit grace on iOS; `WorkManager` + exit grace on
 * Android) backed by `BackgroundSyncCoordinator`.
 */
export interface NativeBackgroundSyncPlugin {
  clearProfile(): Promise<void>;
  getStatus(): Promise<NativeBackgroundSyncStatus>;
  publishProfile(options: { readonly profileJson: string }): Promise<void>;
  setPendingWriteCount(options: { readonly count: number }): Promise<void>;
}

export const BackgroundSync: NativeBackgroundSyncPlugin =
  registerPlugin<NativeBackgroundSyncPlugin>("BackgroundSync");
