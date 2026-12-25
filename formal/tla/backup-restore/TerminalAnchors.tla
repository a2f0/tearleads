-------------------------- MODULE TerminalAnchors --------------------------
EXTENDS Naturals, FiniteSets

(* A full restore preserves the three kinds of local trust anchor:         *)
(* immutable terminal pins, append-only incident evidence, and monotone     *)
(* verification checkpoints. A pin value abstracts the signed organization, *)
(* manifest hash, and purge hash. A checkpoint is a position (an epoch or   *)
(* version) with the hash signed at it. The preflight can race a newly      *)
(* verified purge, incident, or checkpoint advance before restore.          *)
(*                                                                          *)
(* Anybody can have written the file. So a checkpoint in it that is further *)
(* than the one of this device is only a claim, which is kept beside it and *)
(* compared with the next state that this device verifies.                  *)
CONSTANTS Documents, PinValues, Incidents, None,
          MaxPosition, CheckpointHashes,
          PreserveAnchors, RecheckAtCommit, KeepOwnCheckpoints,
          RecordContradictions
ASSUME /\ Documents # {} /\ IsFiniteSet(Documents)
       /\ PinValues # {} /\ IsFiniteSet(PinValues)
       /\ Incidents # {} /\ IsFiniteSet(Incidents)
       /\ None \notin PinValues
       /\ MaxPosition \in Nat \ {0}
       /\ CheckpointHashes # {} /\ None \notin CheckpointHashes
       /\ {PreserveAnchors, RecheckAtCommit, KeepOwnCheckpoints,
           RecordContradictions} \subseteq BOOLEAN

Pins == [Documents -> PinValues \cup {None}]
EmptyPins == [d \in Documents |-> None]
(* Position 0 is a checkpoint not yet taken. *)
Checkpoints ==
  {[position |-> 0, hash |-> None]} \cup
    [position: 1..MaxPosition, hash: CheckpointHashes]
NoCheckpoint == [position |-> 0, hash |-> None]
VARIABLES pins, incidents, checkpoint,
          backupPins, backupIncidents, backupCheckpoint,
          plannedPins, plannedIncidents, plannedCheckpoint, pending,
          claim, contradicted, verified
(* claim: what the last file says beyond the checkpoint of this device.     *)
(* contradicted: whether the last comparison left an incident. verified: a  *)
(* ghost, the last state that this device has verified itself.              *)
vars == <<pins, incidents, checkpoint,
          backupPins, backupIncidents, backupCheckpoint,
          plannedPins, plannedIncidents, plannedCheckpoint, pending,
          claim, contradicted, verified>>

PinsCompatible(a, b) ==
  \A d \in Documents : a[d] = None \/ b[d] = None \/ a[d] = b[d]
(* Two checkpoints conflict when they sign different hashes at one position; *)
(* the restore is refused as forked evidence.                               *)
CheckpointsCompatible(a, b) == a.position # b.position \/ a.hash = b.hash
Compatible ==
  /\ PinsCompatible(pins, backupPins)
  /\ CheckpointsCompatible(checkpoint, backupCheckpoint)
MergePins(a, b) == [d \in Documents |-> IF a[d] = None THEN b[d] ELSE a[d]]
(* The control lets a file that is further move the checkpoint. *)
MergeCheckpoint(a, b) ==
  IF ~KeepOwnCheckpoints /\ b.position > a.position THEN b ELSE a
ClaimOf(a, b) == IF b.position > a.position THEN b ELSE NoCheckpoint
(* The server cannot be at this state now and have been at the claimed one. *)
Contradicts(state, c) ==
  \/ state.position < c.position
  \/ state.position = c.position /\ state.hash # c.hash
RestoredPins(a, b) == IF PreserveAnchors THEN MergePins(a, b) ELSE b
RestoredIncidents(a, b) == IF PreserveAnchors THEN a \cup b ELSE b
RestoredCheckpoint(a, b) == IF PreserveAnchors THEN MergeCheckpoint(a, b) ELSE b

Init ==
  /\ pins = EmptyPins /\ incidents = {} /\ checkpoint = NoCheckpoint
  /\ backupPins = EmptyPins /\ backupIncidents = {}
  /\ backupCheckpoint = NoCheckpoint
  /\ plannedPins = EmptyPins /\ plannedIncidents = {}
  /\ plannedCheckpoint = NoCheckpoint
  /\ pending = FALSE
  /\ claim = NoCheckpoint /\ contradicted = FALSE /\ verified = NoCheckpoint

backupVars == <<backupPins, backupIncidents, backupCheckpoint>>
plannedVars == <<plannedPins, plannedIncidents, plannedCheckpoint>>
claimVars == <<claim, contradicted, verified>>

ObservePurge(d, value) ==
  /\ pins[d] = None
  /\ pins' = [pins EXCEPT ![d] = value]
  /\ UNCHANGED <<incidents, checkpoint, backupVars, plannedVars, pending,
                 claimVars>>

ObserveIncident(i) ==
  /\ incidents' = incidents \cup {i}
  /\ UNCHANGED <<pins, checkpoint, backupVars, plannedVars, pending, claimVars>>

(* The server shows its state, and this device verifies it: a later one, or *)
(* the one it knows. An older or another one is refused, which is no step.  *)
(* A claim refuses nothing. One that this contradicts leaves an incident,   *)
(* and one that the server has passed waits for the history.                *)
Verify(state) ==
  /\ state.position > checkpoint.position \/ state = checkpoint
  /\ state.position > 0
  /\ checkpoint' = state /\ verified' = state
  /\ contradicted' = (RecordContradictions /\ Contradicts(state, claim))
  /\ claim' = IF state.position > claim.position THEN claim ELSE NoCheckpoint
  /\ UNCHANGED <<pins, incidents, backupVars, plannedVars, pending>>

(* A backup may come from another device, including conflicting evidence: *)
(* an older checkpoint, or a different hash signed at the same position.  *)
SelectBackup(p, i, c) ==
  /\ ~pending
  /\ backupPins' = p /\ backupIncidents' = i /\ backupCheckpoint' = c
  /\ UNCHANGED <<pins, incidents, checkpoint, plannedVars, pending, claimVars>>

Preflight ==
  /\ ~pending /\ Compatible
  /\ plannedPins' = RestoredPins(pins, backupPins)
  /\ plannedIncidents' = RestoredIncidents(incidents, backupIncidents)
  /\ plannedCheckpoint' = RestoredCheckpoint(checkpoint, backupCheckpoint)
  /\ pending' = TRUE
  /\ UNCHANGED <<pins, incidents, checkpoint, backupVars, claimVars>>

(* Conflict refusal leaves the database unchanged. The successful merge is *)
(* computed again inside the database write transaction, after any race.    *)
Restore ==
  /\ pending
  /\ IF RecheckAtCommit
       THEN IF Compatible
              THEN /\ pins' = RestoredPins(pins, backupPins)
                   /\ incidents' = RestoredIncidents(incidents, backupIncidents)
                   /\ checkpoint' =
                        RestoredCheckpoint(checkpoint, backupCheckpoint)
                   /\ claim' = ClaimOf(checkpoint, backupCheckpoint)
              ELSE UNCHANGED <<pins, incidents, checkpoint, claim>>
       ELSE /\ pins' = plannedPins
            /\ incidents' = plannedIncidents
            /\ checkpoint' = plannedCheckpoint
            /\ claim' = ClaimOf(checkpoint, backupCheckpoint)
  /\ pending' = FALSE
  /\ UNCHANGED <<backupVars, plannedVars, contradicted, verified>>

Next ==
  \/ \E d \in Documents, v \in PinValues : ObservePurge(d, v)
  \/ \E i \in Incidents : ObserveIncident(i)
  \/ \E state \in Checkpoints : Verify(state)
  \/ \E p \in Pins, i \in SUBSET Incidents, c \in Checkpoints :
       SelectBackup(p, i, c)
  \/ Preflight \/ Restore
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pins \in Pins /\ backupPins \in Pins /\ plannedPins \in Pins
  /\ incidents \subseteq Incidents /\ backupIncidents \subseteq Incidents
  /\ plannedIncidents \subseteq Incidents /\ pending \in BOOLEAN
  /\ {checkpoint, backupCheckpoint, plannedCheckpoint, claim, verified}
       \subseteq Checkpoints
  /\ contradicted \in BOOLEAN
PurgePinsNeverChange ==
  [][\A d \in Documents : pins[d] # None => pins'[d] = pins[d]]_vars
IncidentEvidenceNeverLost == [][incidents \subseteq incidents']_vars
(* A restore never moves a checkpoint below its position, nor swaps the    *)
(* hash signed at a position for another.                                  *)
CheckpointsNeverRegress ==
  [][/\ checkpoint'.position >= checkpoint.position
     /\ checkpoint'.position = checkpoint.position =>
          checkpoint'.hash = checkpoint.hash]_vars
(* A checkpoint refuses what is older. So it has to be a state that the     *)
(* server has shown, or an honest server could be refused for good.         *)
CheckpointsWereVerified == checkpoint = verified
(* A claim goes with the next file, once the server confirms it, or with an *)
(* incident.                                                                *)
ContradictionsAreRecorded ==
  [][claim # NoCheckpoint /\ claim' = NoCheckpoint =>
       \/ (pending /\ ~pending')
       \/ checkpoint' = claim
       \/ contradicted']_vars
=============================================================================
