import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/backup-restore/TerminalAnchors.tla";
const CONFIG = "formal/tla/backup-restore/TerminalAnchors.cfg";

export const TERMINAL_ANCHOR_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "restore-drops-terminal-anchors",
    module: MODULE,
    config: CONFIG,
    constants: { PreserveAnchors: "FALSE" },
    expect: { kind: "action", name: "PurgePinsNeverChange" },
    why: "Replacing security tables with an older backup erases a verified purge decision (#2266).",
  },
  {
    id: "restore-drops-incident-evidence",
    module: MODULE,
    config: CONFIG,
    constants: { PreserveAnchors: "FALSE" },
    expect: { kind: "action", name: "IncidentEvidenceNeverLost" },
    why: "Replacing security tables with an older backup erases recorded incident evidence (#2266).",
  },
  {
    id: "restore-stale-preflight",
    module: MODULE,
    config: CONFIG,
    constants: { RecheckAtCommit: "FALSE" },
    expect: { kind: "action", name: "PurgePinsNeverChange" },
    why: "Reusing a preflight merge loses a purge observed before the database write transaction.",
  },
  {
    id: "restore-stale-incident-preflight",
    module: MODULE,
    config: CONFIG,
    constants: { RecheckAtCommit: "FALSE" },
    expect: { kind: "action", name: "IncidentEvidenceNeverLost" },
    why: "Reusing a preflight merge loses incident evidence observed before the database write transaction.",
  },
  {
    id: "terminal-anchor-restores-older-checkpoint",
    module: MODULE,
    config: CONFIG,
    constants: { PreserveAnchors: "FALSE" },
    expect: { kind: "action", name: "CheckpointsNeverRegress" },
    why: "A restore must keep the checkpoint of this device, or an older backup rolls verification back.",
  },
  {
    id: "terminal-anchor-takes-checkpoint-from-file",
    module: MODULE,
    config: CONFIG,
    constants: { KeepOwnCheckpoints: "FALSE" },
    expect: { kind: "invariant", name: "CheckpointsWereVerified" },
    why: "Anybody can have written a backup. A checkpoint out of one that the server never reached refuses an honest server for good (#4256).",
  },
  {
    id: "terminal-anchor-forgets-a-contradiction",
    module: MODULE,
    config: CONFIG,
    constants: { RecordContradictions: "FALSE" },
    expect: { kind: "action", name: "ContradictionsAreRecorded" },
    why: "A server that contradicts a restored file is followed. Without an incident nobody would learn of it (#4256).",
  },
];
