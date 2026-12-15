---- MODULE RootAccessPropagation ----
EXTENDS Naturals, FiniteSets

(*
 * Bounded safety and liveness model for unwatermarked root-membership access
 * propagation below the root (#3898):
 * - Paired unwatermarked `idsOnly` root-membership sweeps paginated across
 *   multiple pages with mid-sweep failure rollback (never reconciling partial
 *   or failed sweeps).
 * - Local container and linked-document effective-access derivation anchored
 *   to server-accepted parent and link baselines while local `container.move`
 *   and `document.placement` (including `replace_linked_containers` Trash and
 *   chained moves via `Link`/`Unlink`/`Keep` targets) are pending.
 * - Atomic `source_container_id` updates when remote discovery reports a
 *   server-side reparent during a pending local container move.
 * - Paused-organization deferral and mandatory root-crawl request on resume.
 * - `Roster Profiles` document-lane watermark reset (owed listing) upon
 *   promotion from non-admin to admin.
 *)

CONSTANTS MaxPolicyChanges,
    MaxPauses,
    MaxLocalEdits,
    MaxFailures,
    RequireCompleteSweep,
    DeriveDocFromServerLinks,
    PreserveUnlinksOnReplace,
    UpdateMoveSourceOnRemoteMove,
    DeferPausedOrg,
    CrawlOnOrgResume,
    ResetRosterOnAdminPromotion

Roots == {"r1", "r2", "r3"}
Containers == {"r1", "r2", "r3", "sub", "roster"}
DocTargets == {"sub", "r2", "trash"}
Levels == {1, 2, 3}
SweepPhases == {"idle", "page1", "completed", "failed"}

VARIABLES srvLevel,
    srvSubParent,
    locLevel,
    locRootMember,
    locDocLevel,
    rosterOwed,
    movePending,
    moveSource,
    locSubParent,
    deltaSubPending,
    moveCancelled,
    docIntentActive,
    docReplace,
    docSource,
    docLocalLinks,
    docLinkSet,
    docUnlinkSet,
    docKeepSet,
    orgPaused,
    pausedSnapshot,
    pausedDocSnapshot,
    crawlRequested,
    sweepPhase,
    sweepObs,
    policyChanges,
    pauseCount,
    localEdits,
    failCount

srvVars == <<srvLevel, srvSubParent>>
locVars == <<locLevel, locRootMember, locDocLevel, rosterOwed>>
moveVars == <<movePending, moveSource, locSubParent, deltaSubPending, moveCancelled>>
docVars == <<docIntentActive, docReplace, docSource, docLocalLinks, docLinkSet, docUnlinkSet, docKeepSet>>
orgVars == <<orgPaused, pausedSnapshot, pausedDocSnapshot>>
sweepVars == <<crawlRequested, sweepPhase, sweepObs>>
budgetVars == <<policyChanges, pauseCount, localEdits, failCount>>
vars == <<srvVars, locVars, moveVars, docVars, orgVars, sweepVars, budgetVars>>

MaxOverContainers(S, lvlMap) ==
    IF "trash" \in S /\ (\A c \in S : c = "trash") THEN 2
    ELSE LET rank(c) == IF c = "trash" THEN 2 ELSE lvlMap[c]
         IN IF \E c \in S : rank(c) = 3 THEN 3
            ELSE IF \E c \in S : rank(c) = 2 THEN 2
            ELSE 1

\* Server-accepted container links for `doc` reconstructed from local
\* projection plus `document_intent_link_targets` (`Link`/`Unlink`/`Keep`) or
\* legacy `source_container_id` when targets are empty.
DerivedDocLinks ==
    IF ~DeriveDocFromServerLinks \/ ~docIntentActive THEN
        docLocalLinks
    ELSE
        LET keptFromProj == docLocalLinks \ docLinkSet
            baseline == keptFromProj \cup docUnlinkSet \cup docKeepSet
            legacy == IF docLinkSet = {} /\ docUnlinkSet = {} /\ docKeepSet = {}
                         /\ docSource # "none"
                      THEN {docSource}
                      ELSE IF ~PreserveUnlinksOnReplace /\ docReplace /\ docSource # "none"
                      THEN {docSource}
                      ELSE {}
        IN baseline \cup legacy

DeriveNextContainerLevels(obs) ==
    LET nextR1 == IF "r1" \in DOMAIN obs THEN obs["r1"] ELSE locLevel["r1"]
        nextR2 == IF "r2" \in DOMAIN obs THEN obs["r2"] ELSE locLevel["r2"]
        nextR3 == IF "r3" \in DOMAIN obs THEN obs["r3"] ELSE locLevel["r3"]
        effParent == IF movePending THEN moveSource ELSE locSubParent
        parentLvl == IF effParent = "r1" THEN nextR1
                     ELSE IF effParent = "r2" THEN nextR2
                     ELSE nextR3
    IN [c \in Containers |->
        IF c = "r1" THEN nextR1
        ELSE IF c = "r2" THEN nextR2
        ELSE IF c = "r3" THEN nextR3
        ELSE IF c = "sub" THEN parentLvl
        ELSE nextR1]

Init ==
    /\ srvLevel = [r \in Roots |-> IF r = "r3" THEN 1 ELSE 2]
    /\ srvSubParent = "r1"
    /\ locLevel = [c \in Containers |-> IF c = "r3" THEN 1 ELSE 2]
    /\ locRootMember = [r \in Roots |-> TRUE]
    /\ locDocLevel = 2
    /\ rosterOwed = FALSE
    /\ movePending = FALSE
    /\ moveSource = "r1"
    /\ locSubParent = "r1"
    /\ deltaSubPending = FALSE
    /\ moveCancelled = FALSE
    /\ docIntentActive = FALSE
    /\ docReplace = FALSE
    /\ docSource = "none"
    /\ docLocalLinks = {"sub"}
    /\ docLinkSet = {}
    /\ docUnlinkSet = {}
    /\ docKeepSet = {}
    /\ orgPaused = FALSE
    /\ pausedSnapshot = [c \in Containers |-> IF c = "r3" THEN 1 ELSE 2]
    /\ pausedDocSnapshot = 2
    /\ crawlRequested = FALSE
    /\ sweepPhase = "idle"
    /\ sweepObs = [r \in {} |-> 1]
    /\ policyChanges = 0
    /\ pauseCount = 0
    /\ localEdits = 0
    /\ failCount = 0

\* Server-side principal-policy grant change on r1 or r2 without republishing
\* descendant `sub`, `roster`, or linked `doc`.
PolicyChange(r, lvl) ==
    /\ policyChanges < MaxPolicyChanges
    /\ r \in {"r1", "r2"}
    /\ lvl \in {1, 3}
    /\ lvl # srvLevel[r]
    /\ srvLevel' = [srvLevel EXCEPT ![r] = lvl]
    /\ crawlRequested' = TRUE
    /\ policyChanges' = policyChanges + 1
    /\ UNCHANGED <<srvSubParent, locVars, moveVars, docVars, orgVars,
                   sweepPhase, sweepObs, pauseCount, localEdits, failCount>>

\* Local user queues optimistic `container.move` of `sub` from r1 -> r2.
QueueContainerMove ==
    /\ localEdits < MaxLocalEdits
    /\ ~movePending
    /\ ~moveCancelled
    /\ ~docIntentActive
    /\ srvSubParent = "r1"
    /\ movePending' = TRUE
    /\ moveSource' = "r1"
    /\ locSubParent' = "r2"
    /\ localEdits' = localEdits + 1
    /\ UNCHANGED <<srvVars, locVars, deltaSubPending, moveCancelled,
                   docVars, orgVars, sweepVars, policyChanges, pauseCount, failCount>>

\* Another device moves `sub` on the server from r1 -> r3 while local move is pending.
RemoteMoveSub ==
    /\ movePending
    /\ srvSubParent = "r1"
    /\ ~deltaSubPending
    /\ srvSubParent' = "r3"
    /\ deltaSubPending' = TRUE
    /\ UNCHANGED <<srvLevel, locVars, movePending, moveSource, locSubParent,
                   moveCancelled, docVars, orgVars, sweepVars, budgetVars>>

\* Parent-lane delta delivers remote reparent of `sub` to `r3`.
ApplyDeltaSub ==
    /\ deltaSubPending
    /\ deltaSubPending' = FALSE
    /\ moveSource' = IF movePending /\ UpdateMoveSourceOnRemoteMove
                     THEN srvSubParent
                     ELSE moveSource
    /\ locSubParent' = IF movePending THEN locSubParent ELSE srvSubParent
    /\ IF orgPaused /\ DeferPausedOrg THEN
           UNCHANGED <<locLevel, locDocLevel>>
       ELSE
           LET effParent == IF movePending /\ UpdateMoveSourceOnRemoteMove
                            THEN srvSubParent
                            ELSE IF movePending THEN moveSource ELSE srvSubParent
               nextLoc == [locLevel EXCEPT !["sub"] = locLevel[effParent]]
               links == DerivedDocLinks
           IN /\ locLevel' = nextLoc
              /\ locDocLevel' = IF links = {} THEN locDocLevel
                                ELSE MaxOverContainers(links, nextLoc)
    /\ UNCHANGED <<srvVars, locRootMember, rosterOwed, movePending, moveCancelled,
                   docVars, orgVars, sweepVars, budgetVars>>

\* Local user cancels the pending container move after any remote delta applied.
CancelContainerMove ==
    /\ movePending
    /\ ~deltaSubPending
    /\ movePending' = FALSE
    /\ locSubParent' = moveSource
    /\ moveCancelled' = TRUE
    /\ UNCHANGED <<srvVars, locVars, moveSource, deltaSubPending,
                   docVars, orgVars, sweepVars, budgetVars>>

\* Local user queues optimistic non-replace move of `doc` from `sub` -> `r2`.
QueueDocMove ==
    /\ localEdits < MaxLocalEdits
    /\ ~movePending
    /\ ~docIntentActive
    /\ docIntentActive' = TRUE
    /\ docReplace' = FALSE
    /\ docSource' = "sub"
    /\ docLocalLinks' = {"r2"}
    /\ docLinkSet' = {"r2"}
    /\ docUnlinkSet' = {"sub"}
    /\ docKeepSet' = {}
    /\ localEdits' = localEdits + 1
    /\ UNCHANGED <<srvVars, locVars, moveVars, orgVars, sweepVars,
                   policyChanges, pauseCount, failCount>>

\* Local user moves `doc` to Trash (`replace_linked_containers = TRUE`), either
\* directly from `sub` (no explicit source) or chained after moving `sub -> r2`.
QueueDocTrashReplace ==
    /\ ~movePending
    /\ ~docReplace
    /\ IF docIntentActive THEN
           /\ docIntentActive' = TRUE
           /\ docReplace' = TRUE
           /\ docSource' = "r2"
           /\ docLocalLinks' = {"trash"}
           /\ docLinkSet' = {"trash"}
           /\ docUnlinkSet' = IF PreserveUnlinksOnReplace THEN docUnlinkSet ELSE {}
           /\ docKeepSet' = {}
           /\ UNCHANGED localEdits
       ELSE
           /\ localEdits < MaxLocalEdits
           /\ docIntentActive' = TRUE
           /\ docReplace' = TRUE
           /\ docSource' = "none"
           /\ docLocalLinks' = {"trash"}
           /\ docLinkSet' = {"trash"}
           /\ docUnlinkSet' = IF PreserveUnlinksOnReplace THEN {"sub"} ELSE {}
           /\ docKeepSet' = {}
           /\ localEdits' = localEdits + 1
    /\ UNCHANGED <<srvVars, locVars, moveVars, orgVars, sweepVars,
                   policyChanges, pauseCount, failCount>>

\* Local user replaces document links keeping `sub` (`replace_linked_containers = TRUE`,
\* `IntentLinkOperation::Keep` vs erroneously storing kept container as `Link`).
QueueDocReplaceKeep ==
    /\ localEdits < MaxLocalEdits
    /\ ~movePending
    /\ ~docIntentActive
    /\ docIntentActive' = TRUE
    /\ docReplace' = TRUE
    /\ docSource' = "none"
    /\ docLocalLinks' = {"sub"}
    /\ docLinkSet' = IF PreserveUnlinksOnReplace THEN {} ELSE {"sub"}
    /\ docUnlinkSet' = {}
    /\ docKeepSet' = IF PreserveUnlinksOnReplace THEN {"sub"} ELSE {}
    /\ localEdits' = localEdits + 1
    /\ UNCHANGED <<srvVars, locVars, moveVars, orgVars, sweepVars,
                   policyChanges, pauseCount, failCount>>

\* Pause organization sync; capture local access snapshot.
PauseOrg ==
    /\ pauseCount < MaxPauses
    /\ ~orgPaused
    /\ orgPaused' = TRUE
    /\ pausedSnapshot' = locLevel
    /\ pausedDocSnapshot' = locDocLevel
    /\ pauseCount' = pauseCount + 1
    /\ UNCHANGED <<srvVars, locVars, moveVars, docVars, sweepVars,
                   policyChanges, localEdits, failCount>>

\* Resume organization sync; request a root crawl to catch up deferred access.
ResumeOrg ==
    /\ orgPaused
    /\ orgPaused' = FALSE
    /\ crawlRequested' = IF CrawlOnOrgResume THEN TRUE ELSE crawlRequested
    /\ UNCHANGED <<srvVars, locVars, moveVars, docVars, pausedSnapshot,
                   pausedDocSnapshot, sweepPhase, sweepObs, budgetVars>>

\* Start paginated unwatermarked `idsOnly` root-membership sweep: page 1 observes `r1`.
StartSweep ==
    /\ sweepPhase = "idle"
    /\ crawlRequested
    /\ sweepPhase' = "page1"
    /\ sweepObs' = [r \in {"r1"} |-> srvLevel[r]]
    /\ crawlRequested' = FALSE
    /\ UNCHANGED <<srvVars, locVars, moveVars, docVars, orgVars, budgetVars>>

\* Page 2 completes the sweep, observing `r2` and `r3` alongside page 1's `r1`.
SweepPage2 ==
    /\ sweepPhase = "page1"
    /\ sweepPhase' = "completed"
    /\ sweepObs' = [r \in Roots |-> IF r = "r1" THEN sweepObs["r1"] ELSE srvLevel[r]]
    /\ UNCHANGED <<srvVars, locVars, moveVars, docVars, orgVars, crawlRequested, budgetVars>>

\* Page 2 fails (HTTP 500 or protocol error), scheduling retry via backoff.
FailSweepPage2 ==
    /\ sweepPhase = "page1"
    /\ failCount < MaxFailures
    /\ sweepPhase' = "failed"
    /\ crawlRequested' = TRUE
    /\ failCount' = failCount + 1
    /\ UNCHANGED <<srvVars, locVars, moveVars, docVars, orgVars,
                   sweepObs, policyChanges, pauseCount, localEdits>>

\* Abort a failed sweep without reconciling partial observations.
AbortFailedSweep ==
    /\ sweepPhase = "failed"
    /\ RequireCompleteSweep
    /\ sweepPhase' = "idle"
    /\ sweepObs' = [r \in {} |-> 1]
    /\ UNCHANGED <<srvVars, locVars, moveVars, docVars, orgVars, crawlRequested, budgetVars>>

\* Reconcile local effective access levels in one savepoint from sweep observations.
ReconcileSweep ==
    /\ (sweepPhase = "completed" \/ (~RequireCompleteSweep /\ sweepPhase = "failed"))
    /\ sweepPhase' = "idle"
    /\ sweepObs' = [r \in {} |-> 1]
    /\ IF orgPaused /\ DeferPausedOrg THEN
           UNCHANGED locVars
       ELSE
           LET nextLoc == DeriveNextContainerLevels(sweepObs)
               links == DerivedDocLinks
               nextDoc == IF links = {} THEN locDocLevel
                          ELSE MaxOverContainers(links, nextLoc)
               promotedRoster == locLevel["roster"] < 3 /\ nextLoc["roster"] = 3
           IN /\ locRootMember' = [r \in Roots |-> r \in DOMAIN sweepObs]
              /\ locLevel' = nextLoc
              /\ locDocLevel' = nextDoc
              /\ rosterOwed' = IF promotedRoster /\ ResetRosterOnAdminPromotion
                               THEN TRUE
                               ELSE rosterOwed
    /\ UNCHANGED <<srvVars, moveVars, docVars, orgVars, crawlRequested, budgetVars>>

Stutter == UNCHANGED vars

Next ==
    \/ \E r \in {"r1", "r2"}, lvl \in {1, 3} : PolicyChange(r, lvl)
    \/ QueueContainerMove
    \/ RemoteMoveSub
    \/ ApplyDeltaSub
    \/ CancelContainerMove
    \/ QueueDocMove
    \/ QueueDocTrashReplace
    \/ QueueDocReplaceKeep
    \/ PauseOrg
    \/ ResumeOrg
    \/ StartSweep
    \/ SweepPage2
    \/ FailSweepPage2
    \/ AbortFailedSweep
    \/ ReconcileSweep
    \/ Stutter

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ WF_vars(ApplyDeltaSub)
    /\ WF_vars(ResumeOrg)
    /\ WF_vars(StartSweep)
    /\ WF_vars(SweepPage2)
    /\ WF_vars(AbortFailedSweep)
    /\ WF_vars(ReconcileSweep)

TypeOK ==
    /\ srvLevel \in [Roots -> Levels]
    /\ srvSubParent \in Roots
    /\ locLevel \in [Containers -> Levels]
    /\ locRootMember \in [Roots -> BOOLEAN]
    /\ locDocLevel \in Levels
    /\ rosterOwed \in BOOLEAN
    /\ movePending \in BOOLEAN
    /\ moveSource \in Roots
    /\ locSubParent \in Roots
    /\ deltaSubPending \in BOOLEAN
    /\ moveCancelled \in BOOLEAN
    /\ docIntentActive \in BOOLEAN
    /\ docReplace \in BOOLEAN
    /\ docSource \in (DocTargets \cup {"none"})
    /\ docLocalLinks \subseteq DocTargets
    /\ docLinkSet \subseteq DocTargets
    /\ docUnlinkSet \subseteq DocTargets
    /\ docKeepSet \subseteq DocTargets
    /\ orgPaused \in BOOLEAN
    /\ crawlRequested \in BOOLEAN
    /\ sweepPhase \in SweepPhases

\* Safety: an incomplete/failed sweep must never drop or demote live roots.
NoPartialSweepDemotion ==
    \A r \in Roots : locRootMember[r] = TRUE

\* Safety: paused organization's local container and document access stay frozen.
PausedOrgUnmodified ==
    orgPaused => (locLevel = pausedSnapshot /\ locDocLevel = pausedDocSnapshot)

\* Safety: cancelling a pending container move restores the server-accepted parent.
CancelledMoveRestoresServerParent ==
    moveCancelled => locSubParent = srvSubParent

\* Safety: promoting `Roster Profiles` to admin always owes a document-lane listing.
RosterAdminOwesListing ==
    locLevel["roster"] = 3 => rosterOwed

\* Safety: once quiescent (unpaused, no crawl/delta pending, sweep idle),
\* local container and document effective access match server-accepted truth.
QuiescentAccessMatchesServer ==
    (~orgPaused /\ ~crawlRequested /\ ~deltaSubPending /\ sweepPhase = "idle") =>
        /\ locLevel["r1"] = srvLevel["r1"]
        /\ locLevel["r2"] = srvLevel["r2"]
        /\ locLevel["r3"] = srvLevel["r3"]
        /\ locLevel["sub"] = srvLevel[srvSubParent]
        /\ locLevel["roster"] = srvLevel["r1"]
        /\ locDocLevel = srvLevel[srvSubParent]

\* Liveness: once policy changes and pauses stop, local container and document
\* access levels converge to server-accepted effective access.
Converges ==
    <>[] (
        ~orgPaused =>
            /\ locLevel["r1"] = srvLevel["r1"]
            /\ locLevel["r2"] = srvLevel["r2"]
            /\ locLevel["sub"] = srvLevel[srvSubParent]
            /\ locLevel["roster"] = srvLevel["r1"]
            /\ locDocLevel = srvLevel[srvSubParent]
    )

====
