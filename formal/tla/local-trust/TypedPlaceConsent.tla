-------------------------- MODULE TypedPlaceConsent --------------------------
(* Models `document_typed_places`, `container_signed_places`, and `HeldByPlace`
   consent for one document across two edits, lying folder listings, concurrent
   signed folder moves, backup restores, hold prompts, listing rechecks, and
   explicit user confirmations or folder choices. *)

CONSTANTS RecordRecoveryPlace, PreserveFirstTypedPlace, NarrowOnLaterEdit,
          CheckSignedPlace, KeepRecoverySentinelOnRecheck,
          ConfirmMatchesHeldPath, ResetRestoredPlace, AlwaysHold
ASSUME {RecordRecoveryPlace, PreserveFirstTypedPlace, NarrowOnLaterEdit,
        CheckSignedPlace, KeepRecoverySentinelOnRecheck,
        ConfirmMatchesHeldPath, ResetRestoredPlace, AlwaysHold} \subseteq BOOLEAN

Folders == {"private", "sharedA", "sharedB"}
SharedFolders == {"sharedA", "sharedB"}
Shown == Folders \cup {"recovery"}
Edits == {"e1", "e2"}

Readers(p) == IF p \in SharedFolders THEN {p} ELSE {}
AllowedReaders(tp) == IF tp \in SharedFolders THEN {tp} ELSE {}

VARIABLES shown, signedPlace, typedPlace, heldPath, promptPath,
          typed, unsent, consentedFor, sentTo, restored
vars == <<shown, signedPlace, typedPlace, heldPath, promptPath,
          typed, unsent, consentedFor, sentTo, restored>>

Init ==
  /\ shown \in Folders
  /\ signedPlace \in Folders
  /\ typedPlace = "none"
  /\ heldPath = "none"
  /\ promptPath = "none"
  /\ typed = {}
  /\ unsent = {}
  /\ consentedFor = [e \in Edits |-> {}]
  /\ sentTo = [e \in Edits |-> {}]
  /\ restored = FALSE

NextEdit == IF "e1" \notin typed THEN "e1" ELSE "e2"

RecordedForShown ==
  IF shown = "recovery"
  THEN (IF RecordRecoveryPlace THEN "recovery" ELSE "none")
  ELSE shown

(* Preserving the first typed place prevents a later wider listing from
   expanding consent; NarrowOnLaterEdit additionally intersects consent when a
   later edit is typed while shown in a narrower or disjoint place. *)
NarrowPlace(existing, current) ==
  IF AllowedReaders(existing) \subseteq Readers(current)
  THEN existing
  ELSE IF current = "private" THEN "private"
  ELSE IF RecordRecoveryPlace THEN "recovery" ELSE "none"

NextTypedPlace(existing, current) ==
  IF ~PreserveFirstTypedPlace \/ existing = "none"
  THEN RecordedForShown
  ELSE IF NarrowOnLaterEdit
       THEN NarrowPlace(existing, current)
       ELSE existing

TypeEdit ==
  /\ typed # Edits
  /\ LET e == NextEdit
         effectivePlace == IF unsent = {} THEN "none" ELSE typedPlace
     IN /\ typed' = typed \cup {e}
        /\ unsent' = unsent \cup {e}
        /\ consentedFor' = [consentedFor EXCEPT ![e] = Readers(shown)]
        /\ typedPlace' = NextTypedPlace(effectivePlace, shown)
        /\ heldPath' = IF unsent = {} THEN "none" ELSE heldPath
        /\ promptPath' = IF unsent = {} THEN "none" ELSE promptPath
  /\ UNCHANGED <<shown, signedPlace, sentTo, restored>>

(* An unsigned listing tombstone hides the note from every folder, so the UI
   shows it only in Recovery. *)
LyingListingHide ==
  /\ shown \in Folders
  /\ shown' = "recovery"
  /\ UNCHANGED <<signedPlace, typedPlace, heldPath, promptPath,
                  typed, unsent, consentedFor, sentTo, restored>>

(* An unsigned listing shows the note in another folder than its signed one. *)
LyingListingShow ==
  /\ \E f \in Folders : f # shown /\ shown' = f
  /\ UNCHANGED <<signedPlace, typedPlace, heldPath, promptPath,
                  typed, unsent, consentedFor, sentTo, restored>>

(* The server's verified signed placement changes to another folder. *)
ServerMoveShared ==
  /\ \E f \in Folders : f # signedPlace /\ signedPlace' = f
  /\ UNCHANGED <<shown, typedPlace, heldPath, promptPath,
                  typed, unsent, consentedFor, sentTo, restored>>

(* Restoring a backup whose unsent work is shown elsewhere than its stored
   `document_typed_places` row must reset the row to the author-only sentinel. *)
BackupRestoreMismatch ==
  /\ ~restored
  /\ typed = {}
  /\ \E shownAfter \in {"private", "recovery"}, stalePlace \in SharedFolders :
       /\ restored' = TRUE
       /\ shown' = shownAfter
       /\ typed' = {"e1"}
       /\ unsent' = {"e1"}
       /\ consentedFor' = [consentedFor EXCEPT !["e1"] = Readers(shownAfter)]
       /\ typedPlace' = IF ResetRestoredPlace THEN "recovery" ELSE stalePlace
       /\ heldPath' = "none"
       /\ promptPath' = "none"
  /\ UNCHANGED <<signedPlace, sentTo>>

Matched == Readers(signedPlace) \subseteq AllowedReaders(typedPlace)

NeedsHold ==
  \/ AlwaysHold
  \/ (CheckSignedPlace /\ ~Matched)

CheckPlaceAndSend ==
  /\ unsent # {}
  /\ IF NeedsHold
     THEN /\ heldPath # signedPlace
          /\ heldPath' = signedPlace
          /\ UNCHANGED <<shown, signedPlace, typedPlace, promptPath,
                          typed, unsent, consentedFor, sentTo, restored>>
     ELSE /\ sentTo' = [e \in Edits |->
                          IF e \in unsent
                          THEN sentTo[e] \cup Readers(signedPlace)
                          ELSE sentTo[e]]
          /\ unsent' = {}
          /\ heldPath' = "none"
          /\ promptPath' = "none"
          /\ UNCHANGED <<shown, signedPlace, typedPlace, typed, consentedFor, restored>>

DisplayHoldPrompt ==
  /\ heldPath # "none"
  /\ promptPath # heldPath
  /\ promptPath' = heldPath
  /\ UNCHANGED <<shown, signedPlace, typedPlace, heldPath,
                  typed, unsent, consentedFor, sentTo, restored>>

(* A folder listing update rechecks held rows (`recheck_places_in`), clearing
   `held_path` while preserving the non-empty `path = '/'` recovery sentinel. *)
RecheckPlaces ==
  /\ heldPath # "none"
  /\ heldPath' = "none"
  /\ typedPlace' = IF ~KeepRecoverySentinelOnRecheck /\ typedPlace = "recovery"
                   THEN "none" ELSE typedPlace
  /\ UNCHANGED <<shown, signedPlace, promptPath,
                  typed, unsent, consentedFor, sentTo, restored>>

(* Explicit confirmation approves only the path shown in the prompt; SQL
   promotes `path = held_path` only when `held_path` still matches the prompt. *)
ConfirmHeldPlace ==
  /\ promptPath # "none"
  /\ heldPath # "none"
  /\ ConfirmMatchesHeldPath => heldPath = promptPath
  /\ consentedFor' = [e \in Edits |->
                        IF e \in unsent
                        THEN consentedFor[e] \cup Readers(promptPath)
                        ELSE consentedFor[e]]
  /\ typedPlace' = heldPath
  /\ heldPath' = "none"
  /\ promptPath' = "none"
  /\ UNCHANGED <<shown, signedPlace, typed, unsent, sentTo, restored>>

UserChooseFolder ==
  /\ unsent # {}
  /\ \E f \in Folders :
       /\ (f # shown \/ f # typedPlace \/ heldPath # "none")
       /\ shown' = f
       /\ consentedFor' = [e \in Edits |->
                             IF e \in unsent
                             THEN consentedFor[e] \cup Readers(f)
                             ELSE consentedFor[e]]
       /\ typedPlace' = f
       /\ heldPath' = "none"
       /\ promptPath' = "none"
  /\ UNCHANGED <<signedPlace, typed, unsent, sentTo, restored>>

Next ==
  \/ TypeEdit
  \/ LyingListingHide
  \/ LyingListingShow
  \/ ServerMoveShared
  \/ BackupRestoreMismatch
  \/ CheckPlaceAndSend
  \/ DisplayHoldPrompt
  \/ RecheckPlaces
  \/ ConfirmHeldPlace
  \/ UserChooseFolder
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ WF_vars(CheckPlaceAndSend)

TypeOK ==
  /\ shown \in Shown
  /\ signedPlace \in Folders
  /\ typedPlace \in Shown \cup {"none"}
  /\ heldPath \in Folders \cup {"none"}
  /\ promptPath \in Folders \cup {"none"}
  /\ typed \subseteq Edits
  /\ unsent \subseteq typed
  /\ consentedFor \in [Edits -> SUBSET SharedFolders]
  /\ sentTo \in [Edits -> SUBSET SharedFolders]
  /\ restored \in BOOLEAN

NoUnconsentedDisclosure == \A e \in Edits : sentTo[e] \subseteq consentedFor[e]
AuthorOnlyNeverHeld == heldPath # "private"
QuiescentProgress == (<>[]Matched) => <>[](unsent = {})
=============================================================================
