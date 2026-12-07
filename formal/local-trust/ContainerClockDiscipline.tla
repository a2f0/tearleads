-------------------- MODULE ContainerClockDiscipline --------------------
EXTENDS Naturals

CONSTANTS MaxClock, MaxPendingMeta, MaxOps,
          ResolveShareClockInTx,
          SettleCreateBeforeClockCheck,
          ClampStalePreScanInTx,
          ProtectNewEditFromPreScanInTx,
          ClampOnConflictSettlement

ASSUME /\ MaxClock \in Nat /\ MaxClock >= 2
       /\ MaxPendingMeta \in Nat /\ MaxPendingMeta >= 1
       /\ MaxOps \in Nat /\ MaxOps >= 1
       /\ {ResolveShareClockInTx, SettleCreateBeforeClockCheck,
           ClampStalePreScanInTx, ProtectNewEditFromPreScanInTx,
           ClampOnConflictSettlement} \subseteq BOOLEAN

Clocks == 0..MaxClock
NonZeroClocks == 1..MaxClock

VARIABLES localClock, serverClock, pendingMeta, pendingCreate, pendingMove,
          pendingEditClock, hydrateServerClock, hydratePreScanClock, opsLeft

vars == <<localClock, serverClock, pendingMeta, pendingCreate, pendingMove,
          pendingEditClock, hydrateServerClock, hydratePreScanClock, opsLeft>>

Max(a, b) == IF a >= b THEN a ELSE b

HasPendingWork(pm, pc, mv) == (pm > 0) \/ pc \/ mv

ResolveServerAckClock(curLocal, srvClock, hasPending) ==
  IF srvClock = 0 THEN curLocal
  ELSE IF hasPending /\ curLocal > srvClock THEN curLocal
  ELSE srvClock

Init ==
  /\ \/ (* Offline-created container with its initial metadata seed queued. *)
        \E t \in NonZeroClocks :
          /\ localClock = t
          /\ serverClock = 0
          /\ pendingMeta = 1
          /\ pendingCreate = TRUE
          /\ pendingMove = FALSE
          /\ pendingEditClock = t
     \/ (* Already-synced remote container with clean clocks. *)
        \E s \in NonZeroClocks :
          /\ localClock = s
          /\ serverClock = s
          /\ pendingMeta = 0
          /\ pendingCreate = FALSE
          /\ pendingMove = FALSE
          /\ pendingEditClock = 0
  /\ hydrateServerClock = 0
  /\ hydratePreScanClock = 0
  /\ opsLeft = MaxOps

(* Local rename/icon edit enqueues a metadata update and stamps wall clock. *)
LocalRename ==
  /\ opsLeft > 0
  /\ pendingMeta < MaxPendingMeta
  /\ \E w \in NonZeroClocks :
       /\ w >= localClock
       /\ localClock' = w
       /\ pendingMeta' = pendingMeta + 1
       /\ pendingEditClock' = Max(pendingEditClock, w)
  /\ opsLeft' = opsLeft - 1
  /\ UNCHANGED <<serverClock, pendingCreate, pendingMove,
                  hydrateServerClock, hydratePreScanClock>>

(* Local move queues a move intent (or re-queues a pending create) at wall clock. *)
LocalMove ==
  /\ opsLeft > 0
  /\ \E w \in NonZeroClocks :
       /\ w >= localClock
       /\ localClock' = w
       /\ IF serverClock = 0
            THEN /\ pendingCreate' = TRUE /\ UNCHANGED pendingMove
            ELSE /\ pendingMove' = TRUE /\ UNCHANGED pendingCreate
       /\ pendingEditClock' = Max(pendingEditClock, w)
  /\ opsLeft' = opsLeft - 1
  /\ UNCHANGED <<serverClock, pendingMeta,
                  hydrateServerClock, hydratePreScanClock>>

(* Share/duplicate-share persists serverTimestamps; post-response wall clock
   can exceed the server's commit timestamp. *)
CommitShare ==
  /\ opsLeft > 0
  /\ serverClock > 0
  /\ \E srv \in serverClock..MaxClock :
       \E wallClock \in srv..MaxClock :
       /\ serverClock' = srv
       /\ localClock' =
            IF ResolveShareClockInTx
              THEN ResolveServerAckClock(
                     localClock,
                     srv,
                     HasPendingWork(pendingMeta, pendingCreate, pendingMove))
              ELSE wallClock
  /\ opsLeft' = opsLeft - 1
  /\ UNCHANGED <<pendingMeta, pendingCreate, pendingMove, pendingEditClock,
                  hydrateServerClock, hydratePreScanClock>>

(* Create settlement clears the create intent (optionally converting a
   concurrent local move into a move intent) and optional metadata seed. *)
CommitCreate ==
  /\ pendingCreate
  /\ serverClock = 0
  /\ \E srv \in NonZeroClocks, withSeed \in BOOLEAN, convertedToMove \in BOOLEAN :
       LET nextMeta == IF withSeed /\ pendingMeta > 0 THEN pendingMeta - 1 ELSE pendingMeta
           nextMove == pendingMove \/ convertedToMove
           nextPending == HasPendingWork(nextMeta, FALSE, nextMove)
           checkedPending ==
             IF SettleCreateBeforeClockCheck
               THEN nextPending
               ELSE HasPendingWork(nextMeta, pendingCreate, nextMove)
       IN /\ serverClock' = srv
          /\ pendingMeta' = nextMeta
          /\ pendingCreate' = FALSE
          /\ pendingMove' = nextMove
          /\ localClock' = ResolveServerAckClock(localClock, srv, checkedPending)
          /\ pendingEditClock' = IF nextPending THEN pendingEditClock ELSE 0
          /\ UNCHANGED <<hydrateServerClock, hydratePreScanClock, opsLeft>>

(* Move settlement deletes the move intent and persists the server clock. *)
CommitMove ==
  /\ pendingMove
  /\ serverClock > 0
  /\ \E srv \in serverClock..MaxClock :
       LET nextPending == HasPendingWork(pendingMeta, pendingCreate, FALSE)
       IN /\ serverClock' = srv
          /\ pendingMove' = FALSE
          /\ localClock' = ResolveServerAckClock(localClock, srv, nextPending)
          /\ pendingEditClock' = IF nextPending THEN pendingEditClock ELSE 0
          /\ UNCHANGED <<pendingMeta, pendingCreate,
                          hydrateServerClock, hydratePreScanClock, opsLeft>>

(* Hydration scans pending work outside the SQLite transaction. *)
BeginHydrate ==
  /\ opsLeft > 0
  /\ hydrateServerClock = 0
  /\ \E srv \in Max(1, serverClock)..MaxClock :
       /\ hydrateServerClock' = srv
       /\ hydratePreScanClock' =
            ResolveServerAckClock(
              localClock,
              srv,
              HasPendingWork(pendingMeta, pendingCreate, pendingMove))
  /\ opsLeft' = opsLeft - 1
  /\ UNCHANGED <<localClock, serverClock, pendingMeta, pendingCreate,
                  pendingMove, pendingEditClock>>

(* Hydration commits inside SQLite (rejecting any listing older than serverClock). *)
CommitHydrate ==
  /\ hydrateServerClock > 0
  /\ IF hydrateServerClock < serverClock
       THEN /\ UNCHANGED <<localClock, serverClock>>
       ELSE LET srv == hydrateServerClock
                hasPending == HasPendingWork(pendingMeta, pendingCreate, pendingMove)
                resolved == ResolveServerAckClock(localClock, srv, hasPending)
            IN /\ serverClock' = srv
               /\ localClock' =
                    IF ~hasPending /\ ~ClampStalePreScanInTx
                      THEN hydratePreScanClock
                    ELSE IF hasPending /\ ~ProtectNewEditFromPreScanInTx
                      THEN hydratePreScanClock
                    ELSE resolved
  /\ hydrateServerClock' = 0
  /\ hydratePreScanClock' = 0
  /\ UNCHANGED <<pendingMeta, pendingCreate, pendingMove, pendingEditClock, opsLeft>>

(* Normal metadata sync settles one accepted update without changing serverClock. *)
CommitMetadataSync ==
  /\ pendingMeta > 0
  /\ serverClock > 0
  /\ LET nextMeta == pendingMeta - 1
         nextPending == HasPendingWork(nextMeta, pendingCreate, pendingMove)
     IN /\ pendingMeta' = nextMeta
        /\ localClock' = IF ~nextPending THEN serverClock ELSE localClock
        /\ pendingEditClock' = IF nextPending THEN pendingEditClock ELSE 0
        /\ UNCHANGED <<serverClock, pendingCreate, pendingMove,
                        hydrateServerClock, hydratePreScanClock, opsLeft>>

(* Conflict or superseded settlement deletes accepted pending updates without
   writing a full container row, and clamps localClock if no work remains. *)
SettleMetadataOnConflict ==
  /\ pendingMeta > 0
  /\ serverClock > 0
  /\ LET nextMeta == pendingMeta - 1
         nextPending == HasPendingWork(nextMeta, pendingCreate, pendingMove)
     IN /\ pendingMeta' = nextMeta
        /\ localClock' =
             IF ~nextPending /\ ClampOnConflictSettlement
               THEN serverClock
               ELSE localClock
        /\ pendingEditClock' = IF nextPending THEN pendingEditClock ELSE 0
        /\ UNCHANGED <<serverClock, pendingCreate, pendingMove,
                        hydrateServerClock, hydratePreScanClock, opsLeft>>

(* Create adoption settles a pending create intent on a hydrated container. *)
AdoptListedCreate ==
  /\ pendingCreate
  /\ serverClock > 0
  /\ \E convertedToMove \in BOOLEAN :
       LET nextMove == pendingMove \/ convertedToMove
           nextPending == HasPendingWork(pendingMeta, FALSE, nextMove)
       IN /\ pendingCreate' = FALSE
          /\ pendingMove' = nextMove
          /\ localClock' =
               IF ~nextPending /\ ClampOnConflictSettlement
                 THEN serverClock
                 ELSE localClock
          /\ pendingEditClock' = IF nextPending THEN pendingEditClock ELSE 0
          /\ UNCHANGED <<serverClock, pendingMeta,
                          hydrateServerClock, hydratePreScanClock, opsLeft>>

(* Abandoning a structurally refused move deletes the move intent and restores
   parentId without a server change, clamping localClock when no work remains. *)
AbandonMove ==
  /\ pendingMove
  /\ serverClock > 0
  /\ LET nextPending == HasPendingWork(pendingMeta, pendingCreate, FALSE)
     IN /\ pendingMove' = FALSE
        /\ localClock' =
             IF ~nextPending /\ ClampOnConflictSettlement
               THEN serverClock
               ELSE localClock
        /\ pendingEditClock' = IF nextPending THEN pendingEditClock ELSE 0
        /\ UNCHANGED <<serverClock, pendingMeta, pendingCreate,
                        hydrateServerClock, hydratePreScanClock, opsLeft>>

Idle == UNCHANGED vars

Next ==
  \/ LocalRename
  \/ LocalMove
  \/ CommitShare
  \/ CommitCreate
  \/ CommitMove
  \/ BeginHydrate
  \/ CommitHydrate
  \/ CommitMetadataSync
  \/ SettleMetadataOnConflict
  \/ AdoptListedCreate
  \/ AbandonMove
  \/ Idle

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ localClock \in Clocks
  /\ serverClock \in Clocks
  /\ pendingMeta \in 0..MaxPendingMeta
  /\ pendingCreate \in BOOLEAN
  /\ pendingMove \in BOOLEAN
  /\ pendingEditClock \in Clocks
  /\ hydrateServerClock \in Clocks
  /\ hydratePreScanClock \in Clocks
  /\ opsLeft \in 0..MaxOps

(* A server-acknowledged container with no queued metadata updates or
   structural intents never leaves localClock > serverClock (which the write
   queue's fallback query would surface as a stuck phantom pending write). *)
NoPhantomPendingWrite ==
  (serverClock > 0 /\ ~HasPendingWork(pendingMeta, pendingCreate, pendingMove))
    => localClock <= serverClock

(* While any local metadata update or structural intent survives, no server
   acknowledgement lowers localClock below the latest pending local edit clock. *)
PendingWorkPreservesClock ==
  HasPendingWork(pendingMeta, pendingCreate, pendingMove)
    => localClock >= pendingEditClock

(* Container server_updated_at never regresses. *)
ServerClockNeverRegresses == [][serverClock' >= serverClock]_vars
=============================================================================
