import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const TERMINAL_ANCHOR_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/backup-restore/TerminalAnchors",
    `
    restore-drops-terminal-anchors | PreserveAnchors=FALSE | action:PurgePinsNeverChange | Replacing security tables with an older backup erases a verified purge decision (#2266).
    restore-drops-incident-evidence | PreserveAnchors=FALSE | action:IncidentEvidenceNeverLost | Replacing security tables with an older backup erases recorded incident evidence (#2266).
    restore-stale-preflight | RecheckAtCommit=FALSE | action:PurgePinsNeverChange | Reusing a preflight merge loses a purge observed before the database write transaction.
    restore-stale-incident-preflight | RecheckAtCommit=FALSE | action:IncidentEvidenceNeverLost | Reusing a preflight merge loses incident evidence observed before the database write transaction.
    terminal-anchor-restores-older-checkpoint | PreserveAnchors=FALSE | action:CheckpointsNeverRegress | A restore must keep the checkpoint of this device, or an older backup rolls verification back.
    terminal-anchor-takes-checkpoint-from-file | KeepOwnCheckpoints=FALSE | CheckpointsWereVerified | Anybody can have written a backup. A checkpoint out of one that the server never reached refuses an honest server for good (#4256).
    terminal-anchor-forgets-a-contradiction | RecordContradictions=FALSE | action:ContradictionsAreRecorded | A server that contradicts a restored file is followed. Without an incident nobody would learn of it (#4256).
    `,
  );
