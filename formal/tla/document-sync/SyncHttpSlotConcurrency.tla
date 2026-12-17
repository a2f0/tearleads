------------------- MODULE SyncHttpSlotConcurrency -------------------
EXTENDS Naturals, FiniteSets

CONSTANTS MaxForeground, MaxRefusals,
          SeparateForegroundSlot, ReadModelPerOrganization,
          ExclusiveExcludesBackground, ExclusiveExcludesForeground,
          DrainForExclusive, RetryRenewsLease, ExpireLease,
          HoldWorkForRenewal, CancelEveryWaiter,
          LocalNeedsNoSlot, SignOutPreempts
ASSUME MaxForeground \in Nat \ {0}
ASSUME MaxRefusals \in Nat
ASSUME {SeparateForegroundSlot, ReadModelPerOrganization,
        ExclusiveExcludesBackground, ExclusiveExcludesForeground,
        DrainForExclusive, RetryRenewsLease, ExpireLease,
        HoldWorkForRenewal, CancelEveryWaiter,
        LocalNeedsNoSlot, SignOutPreempts} \subseteq BOOLEAN

(* "readModel" is a background read-model pass for the one organization that
   the "org" reader also reconciles; "lane" is any other background pass. *)
BackgroundKinds == {"lane", "intent", "discovery", "readModel"}
Readers == {"org", "a", "b"}
Phases == {"waiting", "active", "settled", "abandoned", "stranded"}

VARIABLES background, hinted, reader, exclusive, draining,
          session, refusals, online, offlineUsed, loggedOut,
          local, signOutAsked
vars == <<background, hinted, reader, exclusive, draining,
          session, refusals, online, offlineUsed, loggedOut,
          local, signOutAsked>>
caller == <<local, signOutAsked>>

ActiveReaders == {r \in Readers : reader[r] = "active"}
Idle == background = {} /\ ActiveReaders = {} /\ exclusive # "active"
Usable == session = "usable" \/ ~HoldWorkForRenewal

Init ==
  /\ background = {}
  /\ hinted = TRUE
  /\ reader = [r \in Readers |-> "waiting"]
  /\ exclusive = "waiting"
  /\ draining = FALSE
  /\ session = "usable"
  /\ refusals = 0
  /\ online = TRUE
  /\ offlineUsed = FALSE
  /\ loggedOut = FALSE
  /\ local = "waiting"
  /\ signOutAsked = FALSE

------------------------------------------------------------------------
(* Background demand never ends: every pass but the hinted read-model pass can
   start again as soon as it settles. *)

CanStartBackground(kind) ==
  /\ online /\ ~loggedOut /\ Usable
  /\ session # "renewing"
  /\ ~draining
  /\ ~ExclusiveExcludesBackground \/ exclusive # "active"
  /\ background = {} \/ (background = {"intent"} /\ kind = "discovery")
  /\ SeparateForegroundSlot \/ ActiveReaders = {}
  /\ kind = "readModel" =>
       /\ hinted
       /\ ~ReadModelPerOrganization \/ reader["org"] # "active"

StartBackground(kind) ==
  /\ CanStartBackground(kind)
  /\ background' = background \cup {kind}
  /\ hinted' = (hinted /\ kind # "readModel")
  /\ UNCHANGED <<reader, exclusive, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

SettleBackground(kind) ==
  /\ kind \in background
  /\ background' = background \ {kind}
  /\ UNCHANGED <<hinted, reader, exclusive, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

------------------------------------------------------------------------
(* A refused caller tries again, so a waiting caller is always at its next
   attempt. *)

CanStartReader(r) ==
  /\ ~loggedOut /\ Usable
  /\ session # "renewing"
  /\ ~draining
  /\ ~ExclusiveExcludesForeground \/ exclusive # "active"
  /\ Cardinality(ActiveReaders) < MaxForeground
  /\ SeparateForegroundSlot \/ background = {}
  /\ (r = "org" /\ ReadModelPerOrganization) => "readModel" \notin background

StartReader(r) ==
  /\ reader[r] = "waiting"
  /\ CanStartReader(r)
  /\ reader' = [reader EXCEPT ![r] = "active"]
  /\ UNCHANGED <<background, hinted, exclusive, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

SettleReader(r) ==
  /\ reader[r] = "active"
  /\ reader' = [reader EXCEPT ![r] = "settled"]
  /\ UNCHANGED <<background, hinted, exclusive, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

ExclusiveBlockedByWork ==
  \/ ExclusiveExcludesBackground /\ background # {}
  \/ ExclusiveExcludesForeground /\ ActiveReaders # {}

(* One attempt either starts the exclusive workflow or, when work in flight
   refuses it, takes or renews the drain lease. A refusal by the session does
   neither. *)
AttemptExclusive ==
  /\ exclusive = "waiting"
  /\ ~loggedOut /\ Usable /\ session # "renewing"
  /\ IF ExclusiveBlockedByWork
       THEN /\ draining' = (draining \/ DrainForExclusive)
            /\ UNCHANGED exclusive
       ELSE /\ exclusive' = "active"
            /\ draining' = FALSE
  /\ UNCHANGED <<background, hinted, reader, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

SettleExclusive ==
  /\ exclusive = "active"
  /\ exclusive' = "settled"
  /\ UNCHANGED <<background, hinted, reader, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

AbandonExclusive ==
  /\ exclusive = "waiting"
  /\ exclusive' = "abandoned"
  /\ UNCHANGED <<background, hinted, reader, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

(* Callers try again many times per lease, so a lease that every refusal renews
   runs out only once no caller is being refused by work in flight. *)
LeaseExpires ==
  /\ ExpireLease /\ draining
  /\ \/ ~RetryRenewsLease
     \/ exclusive # "waiting"
     \/ session # "usable"
  /\ draining' = FALSE
  /\ UNCHANGED <<background, hinted, reader, exclusive, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

------------------------------------------------------------------------
(* Any operation in flight can come back refused, including several sent under
   one refused session. An interrupted background pass is queued again; a
   foreground caller gets the error. *)

NextStanding == IF session = "usable" THEN "due" ELSE session
Refused ==
  /\ refusals < MaxRefusals
  /\ refusals' = refusals + 1
  /\ session # "renewing"
  /\ session' = NextStanding
  /\ UNCHANGED <<draining, online, offlineUsed, loggedOut, caller>>

RefuseBackground(kind) ==
  /\ kind \in background
  /\ Refused
  /\ background' = background \ {kind}
  /\ hinted' = (hinted \/ kind = "readModel")
  /\ UNCHANGED <<reader, exclusive, caller>>

RefuseReader(r) ==
  /\ reader[r] = "active"
  /\ Refused
  /\ reader' = [reader EXCEPT ![r] = "settled"]
  /\ UNCHANGED <<background, hinted, exclusive, caller>>

RefuseExclusive ==
  /\ exclusive = "active"
  /\ Refused
  /\ exclusive' = "settled"
  /\ UNCHANGED <<background, hinted, reader, caller>>

StartRenewal ==
  /\ session = "due" /\ online /\ ~loggedOut
  /\ Idle
  /\ session' = "renewing"
  /\ UNCHANGED <<background, hinted, reader, exclusive, draining, refusals,
                  online, offlineUsed, loggedOut, caller>>

SettleRenewal ==
  /\ session = "renewing"
  /\ session' = "usable"
  /\ UNCHANGED <<background, hinted, reader, exclusive, draining, refusals,
                  online, offlineUsed, loggedOut, caller>>

------------------------------------------------------------------------
(* Going offline and logging out drop every operation in flight at once. Each
   dropped foreground operation owes its own caller an answer. *)

FirstActive == CHOOSE r \in ActiveReaders : TRUE
CancelReaders ==
  reader' = [r \in Readers |->
    IF reader[r] # "active" THEN reader[r]
    ELSE IF CancelEveryWaiter \/ r = FirstActive THEN "settled"
    ELSE "stranded"]
CancelInFlight ==
  /\ background' = {}
  /\ hinted' = (hinted \/ "readModel" \in background)
  /\ CancelReaders
  /\ exclusive' = IF exclusive = "active" THEN "settled" ELSE exclusive
  /\ draining' = FALSE

GoOffline ==
  /\ online /\ ~offlineUsed /\ ~loggedOut
  /\ CancelInFlight
  /\ online' = FALSE
  /\ offlineUsed' = TRUE
  /\ session' = IF session = "renewing" THEN "due" ELSE session
  /\ UNCHANGED <<refusals, loggedOut, caller>>

GoOnline ==
  /\ ~online /\ ~loggedOut
  /\ online' = TRUE
  /\ UNCHANGED <<background, hinted, reader, exclusive, draining, session,
                  refusals, offlineUsed, loggedOut, caller>>

AskSignOut ==
  /\ ~signOutAsked
  /\ signOutAsked' = TRUE
  /\ UNCHANGED <<background, hinted, reader, exclusive, draining, session,
                  refusals, online, offlineUsed, loggedOut, local>>

Logout ==
  /\ signOutAsked /\ ~loggedOut
  /\ SignOutPreempts \/ (Idle /\ session # "renewing")
  /\ CancelInFlight
  /\ loggedOut' = TRUE
  /\ session' = "usable"
  /\ UNCHANGED <<refusals, online, offlineUsed, caller>>

(* A workflow that sends no request, or a read that answers itself from local
   state. Without a rule of its own it would wait for a free slot like the rest. *)
RunLocal ==
  /\ local = "waiting"
  /\ LocalNeedsNoSlot \/ (Idle /\ session # "renewing" /\ ~draining)
  /\ local' = "settled"
  /\ UNCHANGED <<background, hinted, reader, exclusive, draining, session,
                  refusals, online, offlineUsed, loggedOut, signOutAsked>>

(* An attempt after logout fails for good instead of waiting. *)
RejectReader(r) ==
  /\ loggedOut /\ reader[r] = "waiting"
  /\ reader' = [reader EXCEPT ![r] = "settled"]
  /\ UNCHANGED <<background, hinted, exclusive, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>
RejectExclusive ==
  /\ loggedOut /\ exclusive = "waiting"
  /\ exclusive' = "settled"
  /\ UNCHANGED <<background, hinted, reader, draining, session, refusals,
                  online, offlineUsed, loggedOut, caller>>

------------------------------------------------------------------------
Next ==
  \/ \E kind \in BackgroundKinds :
       StartBackground(kind) \/ SettleBackground(kind)
         \/ RefuseBackground(kind)
  \/ \E r \in Readers :
       StartReader(r) \/ SettleReader(r) \/ RefuseReader(r) \/ RejectReader(r)
  \/ AttemptExclusive \/ SettleExclusive \/ AbandonExclusive
  \/ RefuseExclusive \/ RejectExclusive
  \/ LeaseExpires \/ StartRenewal \/ SettleRenewal
  \/ GoOffline \/ GoOnline \/ AskSignOut \/ Logout \/ RunLocal
  \/ UNCHANGED vars

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(\E kind \in BackgroundKinds : StartBackground(kind))
  /\ \A kind \in BackgroundKinds : WF_vars(SettleBackground(kind))
  /\ \A r \in Readers :
       /\ WF_vars(StartReader(r))
       /\ WF_vars(SettleReader(r))
       /\ WF_vars(RejectReader(r))
  /\ WF_vars(AttemptExclusive) /\ WF_vars(SettleExclusive)
  /\ WF_vars(RejectExclusive) /\ WF_vars(LeaseExpires)
  /\ WF_vars(StartRenewal) /\ WF_vars(SettleRenewal) /\ WF_vars(GoOnline)
  /\ WF_vars(Logout) /\ WF_vars(RunLocal)

------------------------------------------------------------------------
TypeOK ==
  /\ background \subseteq BackgroundKinds
  /\ reader \in [Readers -> Phases]
  /\ exclusive \in Phases
  /\ session \in {"usable", "due", "renewing"}
  /\ refusals \in 0..MaxRefusals
  /\ local \in {"waiting", "settled"}
  /\ {hinted, draining, online, offlineUsed, loggedOut, signOutAsked}
       \subseteq BOOLEAN

BoundedHttpSlots ==
  /\ Cardinality(ActiveReaders) <= MaxForeground
  /\ Cardinality(background) <= 1 \/ background = {"intent", "discovery"}
ExclusiveMutualExclusion ==
  /\ exclusive = "active" => ActiveReaders = {} /\ session # "renewing"
  /\ session = "renewing" => Idle
NoTapeOverlapWithBackground == exclusive = "active" => background = {}
PerOrgReadModelExclusivity ==
  ~("readModel" \in background /\ reader["org"] = "active")
LogoutCancelsAllWaiters ==
  /\ \A r \in Readers : reader[r] # "stranded"
  /\ loggedOut => Idle

NoNewAuthenticatedWorkWhileRenewing ==
  [][session # "usable" =>
       /\ background' \subseteq background
       /\ \A r \in Readers : reader'[r] = "active" => reader[r] = "active"
       /\ exclusive' = "active" => exclusive = "active"]_vars

ForegroundConcurrentNoStarvation ==
  \A r \in Readers : reader[r] = "waiting" ~> reader[r] = "settled"
ForegroundExclusiveNoStarvation ==
  exclusive = "waiting" ~> exclusive \in {"settled", "abandoned"}
BackgroundResumesAfterAbandon ==
  exclusive = "abandoned" ~> (background # {} \/ loggedOut)
LocalWorkNeverWaits == local = "waiting" => ENABLED RunLocal
SignOutNeverStalls == signOutAsked ~> loggedOut
SessionRenewalDrainsAndResumes ==
  session = "due" ~> session = "usable"
======================================================================
