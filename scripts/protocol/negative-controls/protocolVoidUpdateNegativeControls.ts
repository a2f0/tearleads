import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const VOID_UPDATE_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/document-sync/VoidUpdateProgress",
    `
    void-update-refused | RefuseVoid=TRUE | liveness:DeviceEventuallyCurrent | A false-span update that fails the whole pass keeps every later update from the reader for good (#3135).
    void-update-imports-carried-ops | ImportCarriedOps=TRUE | VoidNeverApplied | Importing what a mismatched payload carries applies an underclaim's hidden operation that no signed span declares (#3135).
    void-update-pull-ignores-cursor | PullUsesCursor=FALSE | ServedOnceAfterProcessed | A pull filtered by frontier alone serves an overclaim on every pass (#3135).
    void-update-cursor-survives-upgrade | KeepCursorOnUpgrade=TRUE | ProcessedDevicesAgree | A cursor kept across a decoder upgrade leaves an honest update the old decoder voided unread for good (#3135).
    void-update-cursor-outlives-frontier | IgnoreCursorVersion=TRUE | ProcessedDevicesAgree | A cursor kept after the local state is replaced by an older copy never pulls what the device lost (#3135).
    void-update-cursor-ignores-pull-premise | IgnorePullPremise=TRUE | ProcessedDevicesAgree | A pull upgraded between its pages, served from a cursor the old decoder stood for, records a cursor past updates the new decoder never judged (#3135).
    void-update-memoizes-runtime-failure | MemoizeRuntimeFailure=TRUE | RuntimeVoidOnlyAfterAttempts | Voiding an update on its first Loro runtime failure loses an honest update that one trap or exhausted allocation hit (#3135).
    void-update-counts-every-runtime-failure | CountEveryFailure=TRUE | AttemptsWithinLifetimes | Counting every runtime failure lets one process a trap left unusable spend every attempt of the updates it reads next (#3135).
    void-update-cursor-past-unsettled | CursorPastUnsettled=TRUE | ProcessedDevicesAgree | A cursor recorded past an update the runtime failed on keeps it from being served again, so the device never holds it (#3135).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/VoidUpdateProgress",
    `
    void-update-kill-unrecorded | RecordBeforeImport=FALSE | liveness:DeviceEventuallyCurrent | A process that dies importing a killer and leaves no window counts nothing, so every lifetime dies on it again (#3194).
    void-update-kill-not-isolated | IsolateKills=FALSE | liveness:DeviceEventuallyCurrent | A death in a window of several updates that isolates nothing serves the same page again, so a killer behind another update is never counted (#3194).
    void-update-kill-counts-page | CountPageKills=TRUE | KilledAttemptsAreIsolated | A death counted toward the first update of a window that held several spends an innocent update's attempts (#3194).
    void-update-hidden-kill-counts | CountHiddenKills=TRUE | FaultFreeDevicesCountNothing | A death after the user hid the app, counted as a visible one, spends attempts on a device whose runtime never failed (#3194).
    `,
    "formal/tla/document-sync/VoidUpdateProgressKills.cfg",
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/VoidUpdateProgress",
    `
    void-update-clean-read-keeps-attempts | KeepAttemptsOnCleanRead=TRUE | VoidOnlyAfterUninterruptedAttempts | A window the process outlived that leaves the attempts of the updates it read lets failures far apart, with clean reads between them, add up to a void (#3194).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/VoidUpdateProgress",
    `
    void-update-trap-without-reload | RecycleRuntime=FALSE | liveness:DeviceEventuallyCurrent | An app that never asks its user to reload after a Loro trap leaves the device held behind an update that always traps, since a lifetime counts only its first failure (#3194).
    `,
    "formal/tla/document-sync/VoidUpdateProgressTraps.cfg",
  ),
];
