------------------------ MODULE TrashPurgePlacement ------------------------
(* Models single-document "Delete forever" from an Explorer Trash context menu
   racing concurrent remote restores, subfolder moves out of Trash, background
   hydration, local hides/moves, and server commit validation (#4105). *)

EXTENDS Naturals, FiniteSets

CONSTANTS BindMenuFolder, BindMenuTrash, CheckSignedHeadPlacement,
          RecheckShownBeforeSubmit, ServerChecksExactHead,
          RequireSoleContainer, RefuseAllPurges
ASSUME {BindMenuFolder, BindMenuTrash, CheckSignedHeadPlacement,
        RecheckShownBeforeSubmit, ServerChecksExactHead,
        RequireSoleContainer, RefuseAllPurges} \subseteq BOOLEAN

Folders == {"trash", "sub", "trashB", "work"}
MenuStartFolders == {"trash", "sub"}
MenuTrash == "trash"

PathOf(f, isSubInTrash) ==
  CASE f = "trash"  -> {"trash"}
    [] f = "sub"    -> IF isSubInTrash THEN {"sub", "trash"} ELSE {"sub"}
    [] f = "trashB" -> {"trashB"}
    [] OTHER        -> {"work"}

LocalEnclosingTrash(links, isSubInTrash) ==
  IF "trash" \in links THEN "trash"
  ELSE IF "sub" \in links /\ isSubInTrash THEN "trash"
  ELSE IF "trashB" \in links THEN "trashB"
  ELSE "none"

MatchesExpected(f, expFolders, expTrash, isSubInTrash) ==
  /\ f \in expFolders
  /\ (expTrash = "none" \/ expTrash \in PathOf(f, isSubInTrash))

RemoteInMenuTrash(links, folder, isSubInTrash) ==
  /\ links = {folder}
  /\ MenuTrash \in PathOf(folder, isSubInTrash)

RemoteInsideMenuTrash(links, isSubInTrash) ==
  \A f \in links : MenuTrash \in PathOf(f, isSubInTrash)

VARIABLES menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
          localLinks, localSubInTrash, hiddenOrLocallyMoved, phase,
          expectedFolders, expectedTrash, fetchedLinks, fetchedSubInTrash,
          fetchedVer, reqVer, purgedOutsideMenuTrash, purgedOutsideTrash,
          purgedWhileHiddenOrMoved
vars == <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
          localLinks, localSubInTrash, hiddenOrLocallyMoved, phase,
          expectedFolders, expectedTrash, fetchedLinks, fetchedSubInTrash,
          fetchedVer, reqVer, purgedOutsideMenuTrash, purgedOutsideTrash,
          purgedWhileHiddenOrMoved>>

Init ==
  /\ menuFolder \in MenuStartFolders
  /\ remoteLinks = {menuFolder}
  /\ subInTrash = TRUE
  /\ headVer = 0
  /\ remoteChanged = FALSE
  /\ localLinks = {menuFolder}
  /\ localSubInTrash = TRUE
  /\ hiddenOrLocallyMoved = FALSE
  /\ phase = "menuOpen"
  /\ expectedFolders = {}
  /\ expectedTrash = "none"
  /\ fetchedLinks = {}
  /\ fetchedSubInTrash = TRUE
  /\ fetchedVer = 0
  /\ reqVer = 0
  /\ purgedOutsideMenuTrash = FALSE
  /\ purgedOutsideTrash = FALSE
  /\ purgedWhileHiddenOrMoved = FALSE

PeerRestoreTargets ==
  { {"work"},
    {"trashB"},
    IF menuFolder = "trash" THEN {"sub"} ELSE {"trash"},
    {menuFolder, "work"} }

(* Another device restores the note to work, moves it to another Trash or
   sibling Trash folder, or multi-links it into work while keeping Trash. *)
PeerRestoreNote ==
  /\ ~remoteChanged
  /\ phase \notin {"purged", "kept"}
  /\ \E nextLinks \in PeerRestoreTargets : remoteLinks' = nextLinks
  /\ headVer' = headVer + 1
  /\ remoteChanged' = TRUE
  /\ UNCHANGED <<menuFolder, subInTrash, localLinks, localSubInTrash,
                  hiddenOrLocallyMoved, phase, expectedFolders, expectedTrash,
                  fetchedLinks, fetchedSubInTrash, fetchedVer, reqVer,
                  purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

(* Another device moves the enclosing subfolder `sub` out of Trash. *)
PeerMoveSubOutOfTrash ==
  /\ ~remoteChanged
  /\ subInTrash
  /\ phase \notin {"purged", "kept"}
  /\ subInTrash' = FALSE
  /\ headVer' = IF "sub" \in remoteLinks THEN headVer + 1 ELSE headVer
  /\ remoteChanged' = TRUE
  /\ UNCHANGED <<menuFolder, remoteLinks, localLinks, localSubInTrash,
                  hiddenOrLocallyMoved, phase, expectedFolders, expectedTrash,
                  fetchedLinks, fetchedSubInTrash, fetchedVer, reqVer,
                  purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

(* Background sync hydrates the peer's remote change into SQLite while the
   Explorer context menu is still open on the stale folder. *)
SyncHydrate ==
  /\ phase = "menuOpen"
  /\ ~hiddenOrLocallyMoved
  /\ (localLinks # remoteLinks \/ localSubInTrash # subInTrash)
  /\ localLinks' = remoteLinks
  /\ localSubInTrash' = subInTrash
  /\ UNCHANGED <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
                  hiddenOrLocallyMoved, phase, expectedFolders, expectedTrash,
                  fetchedLinks, fetchedSubInTrash, fetchedVer, reqVer,
                  purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

(* Before submission, a listing tombstone hides the note or a local user move
   takes it out of its expected Trash folder. *)
ListingHideOrLocalMove ==
  /\ ~hiddenOrLocallyMoved
  /\ phase \in {"menuOpen", "clicked", "fetched"}
  /\ localLinks' \in {{}, {"work"}}
  /\ hiddenOrLocallyMoved' = TRUE
  /\ UNCHANGED <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
                  localSubInTrash, phase, expectedFolders, expectedTrash,
                  fetchedLinks, fetchedSubInTrash, fetchedVer, reqVer,
                  purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

(* Clicking "Delete forever" captures ExpectedPurgePlacement. Without
   BindMenuFolder / BindMenuTrash (#4105), SQLite's hydrated placement is read
   instead of the context menu's folder and Trash root. *)
ClickDeleteForever ==
  /\ phase = "menuOpen"
  /\ expectedFolders' = IF BindMenuFolder THEN {menuFolder} ELSE localLinks
  /\ expectedTrash' = IF BindMenuTrash
                      THEN MenuTrash
                      ELSE LocalEnclosingTrash(localLinks, localSubInTrash)
  /\ phase' = "clicked"
  /\ UNCHANGED <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
                  localLinks, localSubInTrash, hiddenOrLocallyMoved,
                  fetchedLinks, fetchedSubInTrash, fetchedVer, reqVer,
                  purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

FetchHead ==
  /\ phase = "clicked"
  /\ fetchedLinks' = remoteLinks
  /\ fetchedSubInTrash' = subInTrash
  /\ fetchedVer' = headVer
  /\ phase' = "fetched"
  /\ UNCHANGED <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
                  localLinks, localSubInTrash, hiddenOrLocallyMoved,
                  expectedFolders, expectedTrash, reqVer,
                  purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

ShownRecheckPasses ==
  ~RecheckShownBeforeSubmit \/ (localLinks # {} /\ localLinks \subseteq expectedFolders)

ClientCanSubmit ==
  LET inside == {f \in fetchedLinks :
                   MatchesExpected(f, expectedFolders, expectedTrash, fetchedSubInTrash)}
      outside == fetchedLinks \ inside
  IN /\ ~RefuseAllPurges
     /\ ShownRecheckPasses
     /\ (~CheckSignedHeadPlacement \/ inside # {})
     /\ (~RequireSoleContainer \/ (Cardinality(fetchedLinks) = 1 /\ (~CheckSignedHeadPlacement \/ outside = {})))

SignAndSubmit ==
  /\ phase = "fetched"
  /\ IF ClientCanSubmit
     THEN /\ reqVer' = fetchedVer
          /\ phase' = "submitted"
     ELSE /\ reqVer' = reqVer
          /\ phase' = "kept"
  /\ UNCHANGED <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
                  localLinks, localSubInTrash, hiddenOrLocallyMoved,
                  expectedFolders, expectedTrash, fetchedLinks, fetchedSubInTrash,
                  fetchedVer, purgedOutsideMenuTrash, purgedOutsideTrash, purgedWhileHiddenOrMoved>>

ServerAccepts ==
  /\ (~ServerChecksExactHead \/ reqVer = headVer)
  /\ (~RequireSoleContainer \/ Cardinality(remoteLinks) = 1)

ServerCommit ==
  /\ phase = "submitted"
  /\ IF ServerAccepts
     THEN /\ phase' = "purged"
          /\ purgedOutsideMenuTrash' = ~RemoteInMenuTrash(remoteLinks, menuFolder, subInTrash)
          /\ purgedOutsideTrash' = ~RemoteInsideMenuTrash(remoteLinks, subInTrash)
          /\ purgedWhileHiddenOrMoved' = hiddenOrLocallyMoved
     ELSE /\ phase' = "kept"
          /\ purgedOutsideMenuTrash' = FALSE
          /\ purgedOutsideTrash' = FALSE
          /\ purgedWhileHiddenOrMoved' = FALSE
  /\ UNCHANGED <<menuFolder, remoteLinks, subInTrash, headVer, remoteChanged,
                  localLinks, localSubInTrash, hiddenOrLocallyMoved,
                  expectedFolders, expectedTrash, fetchedLinks, fetchedSubInTrash,
                  fetchedVer, reqVer>>

Next ==
  \/ PeerRestoreNote
  \/ PeerMoveSubOutOfTrash
  \/ SyncHydrate
  \/ ListingHideOrLocalMove
  \/ ClickDeleteForever
  \/ FetchHead
  \/ SignAndSubmit
  \/ ServerCommit
  \/ (phase \in {"purged", "kept"} /\ UNCHANGED vars)

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ClickDeleteForever)
  /\ WF_vars(FetchHead)
  /\ WF_vars(SignAndSubmit)
  /\ WF_vars(ServerCommit)

TypeOK ==
  /\ menuFolder \in MenuStartFolders
  /\ remoteLinks \in (SUBSET Folders) \ {{}}
  /\ {subInTrash, remoteChanged, localSubInTrash, hiddenOrLocallyMoved,
      fetchedSubInTrash, purgedOutsideMenuTrash, purgedOutsideTrash,
      purgedWhileHiddenOrMoved} \subseteq BOOLEAN
  /\ headVer \in 0..1
  /\ fetchedVer \in 0..1
  /\ reqVer \in 0..1
  /\ localLinks \subseteq Folders
  /\ expectedFolders \subseteq Folders
  /\ fetchedLinks \subseteq Folders
  /\ expectedTrash \in {"trash", "trashB", "none"}
  /\ phase \in {"menuOpen", "clicked", "fetched", "submitted", "purged", "kept"}

PurgeOnlyFromMenuTrash == ~purgedOutsideMenuTrash
NeverPurgeOutsideMenuTrash == ~purgedOutsideTrash
HiddenOrMovedKept == ~purgedWhileHiddenOrMoved
HonestQuiescentPurgeSucceeds ==
  (phase \in {"purged", "kept"} /\ ~remoteChanged /\ ~hiddenOrLocallyMoved)
    => (phase = "purged")
PurgeTerminates == <>(phase \in {"purged", "kept"})
=============================================================================
