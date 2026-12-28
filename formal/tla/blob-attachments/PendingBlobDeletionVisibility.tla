-------------------- MODULE PendingBlobDeletionVisibility --------------------
EXTENDS FiniteSets

(***************************************************************************)
(* Permission-scoped visibility of pending blob deletions for ordinary     *)
(* organization members across the full blob retention lifecycle:          *)
(* active binding -> detach (grace/eligible) -> live-state GC prune        *)
(* (deletion-pending with transient document provenance) -> physical       *)
(* object deletion, plus concurrent document purge, organization purge,    *)
(* legacy pruned blobs with no provenance, foreign bound roster profiles,  *)
(* container grant/revocation changes, membership changes, and tampered    *)
(* database read projections.                                              *)
(*                                                                         *)
(* Visibility requires BOTH current verified direct organization           *)
(* membership AND current verified read access to at least one live        *)
(* document holding a detached binding (while live/dereferenced) or a      *)
(* transient provenance row (while pruned and awaiting physical deletion). *)
(* Foreign bound roster profiles require container admin on Roster         *)
(* Profiles. Organization attribution alone never authorizes a member, and *)
(* legacy or purge-orphaned pruned blobs fail closed.                      *)
(***************************************************************************)

CONSTANTS Docs, ForeignProfileDocs,
          CheckOrgMembership,         \* require current verified org membership
          RequireSignedVerification,  \* verify signed grants, not projection alone
          EnforceForeignRosterAdmin,  \* withhold foreign roster profile without admin
          RecordProvenanceOnPrune,    \* copy live detached bindings before prune deletes them
          RequireProvenanceForPruned, \* fail closed for pruned blobs without provenance
          ClearProvenanceOnDelete,    \* clear provenance atomically on physical delete
          ClearProvenanceOnDocPurge,  \* clear document provenance on document purge
          ClearProvenanceOnOrgPurge   \* clear org provenance on organization purge

ASSUME /\ IsFiniteSet(Docs)
       /\ ForeignProfileDocs \subseteq Docs
       /\ \A flag \in {CheckOrgMembership, RequireSignedVerification,
                       EnforceForeignRosterAdmin, RecordProvenanceOnPrune,
                       RequireProvenanceForPruned, ClearProvenanceOnDelete,
                       ClearProvenanceOnDocPurge,
                       ClearProvenanceOnOrgPurge} : flag \in BOOLEAN

VARIABLES
  lifecycle,          \* "none", "live", "deref", "pruned", or "deleted"
  activeBindings,     \* live documents currently holding an active binding
  detachedBindings,   \* live documents holding a detached binding
  provenance,         \* blob_deletion_document_provenance document set
  expectedPrunedDocs, \* ghost: live detached docs captured at prune time
  purgedDocs,         \* documents removed by document or organization purge
  orgMember,          \* caller's current verified direct org membership
  docReadable,        \* caller's current verified signed read access per doc
  rosterAdmin,        \* caller's verified admin access on Roster Profiles
  tamperedProjection  \* docs with forged unsigned grant projection rows

vars == << lifecycle, activeBindings, detachedBindings, provenance,
           expectedPrunedDocs, purgedDocs, orgMember, docReadable,
           rosterAdmin, tamperedProjection >>

TypeOK ==
  /\ lifecycle \in {"none", "live", "deref", "pruned", "deleted"}
  /\ activeBindings \in SUBSET Docs
  /\ detachedBindings \in SUBSET Docs
  /\ provenance \in SUBSET Docs
  /\ expectedPrunedDocs \in SUBSET Docs
  /\ purgedDocs \in SUBSET Docs
  /\ orgMember \in BOOLEAN
  /\ docReadable \in [Docs -> BOOLEAN]
  /\ rosterAdmin \in BOOLEAN
  /\ tamperedProjection \in SUBSET Docs

Init ==
  /\ lifecycle = "none"
  /\ activeBindings = {}
  /\ detachedBindings = {}
  /\ provenance = {}
  /\ expectedPrunedDocs = {}
  /\ purgedDocs = {}
  /\ orgMember \in BOOLEAN
  /\ docReadable \in [Docs -> BOOLEAN]
  /\ rosterAdmin \in BOOLEAN
  /\ tamperedProjection = {}

LiveDocs == Docs \ purgedDocs

(* Ground-truth member authorization for one live document. *)
AuthorizedDoc(d) ==
  /\ orgMember
  /\ d \notin purgedDocs
  /\ docReadable[d]
  /\ (d \in ForeignProfileDocs => rosterAdmin)

(* What the member-scoped endpoint evaluates under the configured guards. *)
QueryDocAuthorized(d) ==
  /\ (CheckOrgMembership => orgMember)
  /\ d \notin purgedDocs
  /\ (IF RequireSignedVerification
        THEN docReadable[d]
        ELSE (docReadable[d] \/ d \in tamperedProjection))
  /\ (EnforceForeignRosterAdmin => (d \in ForeignProfileDocs => rosterAdmin))

LiveProvenanceMatch ==
  \E d \in detachedBindings : QueryDocAuthorized(d)

PrunedProvenanceMatch ==
  IF RequireProvenanceForPruned
    THEN \E d \in provenance : QueryDocAuthorized(d)
    ELSE (CheckOrgMembership => orgMember)

QuerySeesBlob ==
  \/ (lifecycle = "deref" /\ activeBindings = {} /\ LiveProvenanceMatch)
  \/ (lifecycle = "pruned" /\ activeBindings = {} /\ PrunedProvenanceMatch)

----------------------------------------------------------------------------
(* Blob and document lifecycle actions *)

(* Bind the blob to a live document, reviving it if dereferenced. A pruned *)
(* or deleted blob id is permanently retired in blob_audit_objects.        *)
Bind(d) ==
  /\ d \in LiveDocs
  /\ lifecycle \in {"none", "live", "deref"}
  /\ d \notin activeBindings
  /\ lifecycle' = "live"
  /\ activeBindings' = activeBindings \cup {d}
  /\ UNCHANGED << detachedBindings, provenance, expectedPrunedDocs,
                  purgedDocs, orgMember, docReadable, rosterAdmin,
                  tamperedProjection >>

(* Detach an active binding on a live document; dereference if last one.   *)
Detach(d) ==
  /\ d \in activeBindings
  /\ LET remaining == activeBindings \ {d}
     IN /\ activeBindings' = remaining
        /\ detachedBindings' = detachedBindings \cup {d}
        /\ lifecycle' = IF remaining = {} THEN "deref" ELSE lifecycle
  /\ UNCHANGED << provenance, expectedPrunedDocs, purgedDocs, orgMember,
                  docReadable, rosterAdmin, tamperedProjection >>

(* Live-state GC prunes a dereferenced blob: copies distinct live-document *)
(* detached bindings into provenance before deleting bindings and blob.    *)
Prune ==
  /\ lifecycle = "deref"
  /\ activeBindings = {}
  /\ LET liveDetached == detachedBindings \ purgedDocs
     IN /\ lifecycle' = "pruned"
        /\ provenance' = IF RecordProvenanceOnPrune THEN liveDetached ELSE {}
        /\ expectedPrunedDocs' = liveDetached
        /\ detachedBindings' = {}
  /\ UNCHANGED << activeBindings, purgedDocs, orgMember, docReadable,
                  rosterAdmin, tamperedProjection >>

(* A legacy blob pruned before provenance retention existed has no rows.   *)
SeedLegacyPruned ==
  /\ lifecycle = "none"
  /\ lifecycle' = "pruned"
  /\ provenance' = {}
  /\ expectedPrunedDocs' = {}
  /\ UNCHANGED << activeBindings, detachedBindings, purgedDocs, orgMember,
                  docReadable, rosterAdmin, tamperedProjection >>

(* Physical object deletion completes and atomically clears provenance.    *)
DeleteObject ==
  /\ lifecycle = "pruned"
  /\ lifecycle' = "deleted"
  /\ provenance' = IF ClearProvenanceOnDelete THEN {} ELSE provenance
  /\ expectedPrunedDocs' = {}
  /\ UNCHANGED << activeBindings, detachedBindings, purgedDocs, orgMember,
                  docReadable, rosterAdmin, tamperedProjection >>

(* Purging a document deletes its bindings and provenance rows; if it held *)
(* the blob's last active binding, the blob becomes dereferenced without   *)
(* surviving bindings for that document.                                   *)
PurgeDoc(d) ==
  /\ d \in LiveDocs
  /\ LET remaining == activeBindings \ {d}
     IN /\ purgedDocs' = purgedDocs \cup {d}
        /\ activeBindings' = remaining
        /\ detachedBindings' = detachedBindings \ {d}
        /\ provenance' = IF ClearProvenanceOnDocPurge
                           THEN provenance \ {d}
                           ELSE provenance
        /\ lifecycle' = IF lifecycle = "live" /\ remaining = {}
                          THEN "deref"
                          ELSE lifecycle
  /\ UNCHANGED << expectedPrunedDocs, orgMember, docReadable, rosterAdmin,
                  tamperedProjection >>

(* Organization purge deletes all documents, bindings, membership, and     *)
(* provenance rows for the organization.                                   *)
OrgPurge ==
  /\ (purgedDocs # Docs \/ provenance # {} \/ orgMember)
  /\ purgedDocs' = Docs
  /\ activeBindings' = {}
  /\ detachedBindings' = {}
  /\ orgMember' = FALSE
  /\ provenance' = IF ClearProvenanceOnOrgPurge THEN {} ELSE provenance
  /\ lifecycle' = IF lifecycle = "live" THEN "deref" ELSE lifecycle
  /\ UNCHANGED << expectedPrunedDocs, docReadable, rosterAdmin,
                  tamperedProjection >>

----------------------------------------------------------------------------
(* Authority changes and adversarial projection tampering *)

ToggleOrgMembership ==
  /\ purgedDocs # Docs
  /\ orgMember' = ~orgMember
  /\ UNCHANGED << lifecycle, activeBindings, detachedBindings, provenance,
                  expectedPrunedDocs, purgedDocs, docReadable, rosterAdmin,
                  tamperedProjection >>

ToggleDocRead(d) ==
  /\ docReadable' = [docReadable EXCEPT ![d] = ~@]
  /\ UNCHANGED << lifecycle, activeBindings, detachedBindings, provenance,
                  expectedPrunedDocs, purgedDocs, orgMember, rosterAdmin,
                  tamperedProjection >>

ToggleRosterAdmin ==
  /\ rosterAdmin' = ~rosterAdmin
  /\ UNCHANGED << lifecycle, activeBindings, detachedBindings, provenance,
                  expectedPrunedDocs, purgedDocs, orgMember, docReadable,
                  tamperedProjection >>

TamperProjection(d) ==
  /\ d \notin tamperedProjection
  /\ tamperedProjection' = tamperedProjection \cup {d}
  /\ UNCHANGED << lifecycle, activeBindings, detachedBindings, provenance,
                  expectedPrunedDocs, purgedDocs, orgMember, docReadable,
                  rosterAdmin >>

Idle == UNCHANGED vars

Next ==
  \/ \E d \in Docs : Bind(d) \/ Detach(d) \/ PurgeDoc(d)
                     \/ ToggleDocRead(d) \/ TamperProjection(d)
  \/ Prune \/ SeedLegacyPruned \/ DeleteObject \/ OrgPurge
  \/ ToggleOrgMembership \/ ToggleRosterAdmin
  \/ Idle

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
(* Safety invariants *)

(* An ordinary member sees the blob only when currently an org member,     *)
(* the blob is dereferenced or pruned with no active bindings, and at      *)
(* least one live provenance document is currently authorized.             *)
OnlyAuthorizedMemberSeesBlob ==
  QuerySeesBlob =>
    /\ orgMember
    /\ lifecycle \in {"deref", "pruned"}
    /\ activeBindings = {}
    /\ (lifecycle = "deref" => \E d \in detachedBindings : AuthorizedDoc(d))
    /\ (lifecycle = "pruned" => \E d \in provenance : AuthorizedDoc(d))

(* After live-state GC prunes a blob, any live document that held a        *)
(* detached binding at prune time continues to authorize visibility while  *)
(* physical deletion is pending.                                           *)
PrunedProvenanceMatchesLiveDetached ==
  lifecycle = "pruned" =>
    \A d \in expectedPrunedDocs \ purgedDocs :
      AuthorizedDoc(d) => QuerySeesBlob

(* Completing physical object deletion leaves zero provenance rows.        *)
DeletedBlobHasNoProvenance ==
  lifecycle = "deleted" => provenance = {}

(* Purged documents retain no provenance rows.                             *)
PurgedDocHasNoProvenance ==
  \A d \in purgedDocs : d \notin provenance

(* Provenance rows exist only while physical deletion is pending.          *)
ProvenanceOnlyWhilePruned ==
  provenance # {} => lifecycle = "pruned"

=============================================================================
