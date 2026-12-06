-------------------- MODULE AttachmentBindAccessState --------------------
EXTENDS Naturals

CONSTANTS MaxRotations, MaxStages,
          ServerChecksAccessEpoch,
          ServerChecksWriterAuth,
          KeepStageOnRefusal,
          ClientReplansOnStale,
          ClientReusesStage,
          ClientDropsCarriedSyncOnReplan

ASSUME /\ MaxRotations \in Nat /\ MaxStages \in Nat
       /\ {ServerChecksAccessEpoch, ServerChecksWriterAuth, KeepStageOnRefusal,
           ClientReplansOnStale, ClientReusesStage,
           ClientDropsCarriedSyncOnReplan} \subseteq BOOLEAN

(* An attachment upload stages DEK-encrypted ciphertext bytes under a random
   content key independent of container KEKs, then binds by wrapping that
   content key to the document's current linked container KEKs and signing an
   `attachment.bind` event + write header against the current container and
   document manifest heads (`plannedEpoch`). Between staging and binding, a
   concurrent container recite, group policy commit, KEK rotation, or document
   link change can advance `accessEpoch`, and an authority revocation can
   revoke the writer (`RevokeWriter`). A bind may also carry a deferred
   initial `documentSync` signed against `carriedSyncEpoch`. When the server
   refuses with `409 attachment_access_state_stale`, the transaction rolls
   back leaving the completed stage intact; the uploader evicts its cached
   projection, refreshes to the new `accessEpoch`, drops any stale carried
   `documentSync` (which syncs on its own), re-wraps and re-signs, and
   retries without opening a second multipart stage. *)
VARIABLES accessEpoch, writerAuthorized, stage, stagesOpened, uploader,
          plannedEpoch, carriedSync, carriedSyncEpoch,
          boundEpoch, boundAtServerEpoch, boundWhileAuthorized

vars == <<accessEpoch, writerAuthorized, stage, stagesOpened, uploader,
          plannedEpoch, carriedSync, carriedSyncEpoch,
          boundEpoch, boundAtServerEpoch, boundWhileAuthorized>>

MaxEpoch == MaxRotations + 1
StageStates == {"none", "complete", "promoted", "expired"}
UploaderStates == {"plan", "stage", "ready", "stale", "bound", "failed"}
CarriedSyncStates == {"none", "initial", "dropped"}

Init ==
  /\ accessEpoch = 1
  /\ writerAuthorized = TRUE
  /\ stage = "none"
  /\ stagesOpened = 0
  /\ uploader = "plan"
  /\ plannedEpoch = 0
  /\ carriedSync \in {"none", "initial"}
  /\ carriedSyncEpoch = 0
  /\ boundEpoch = 0
  /\ boundAtServerEpoch = 0
  /\ boundWhileAuthorized = FALSE

(* Resolve writer projection and wrap the content key before staging. *)
Plan ==
  /\ uploader = "plan"
  /\ IF ~writerAuthorized
       THEN /\ uploader' = "failed"
            /\ UNCHANGED <<plannedEpoch, carriedSyncEpoch>>
       ELSE /\ plannedEpoch' = accessEpoch
            /\ carriedSyncEpoch' =
                 IF carriedSync = "initial" THEN accessEpoch ELSE 0
            /\ uploader' = "stage"
  /\ UNCHANGED <<accessEpoch, writerAuthorized, stage, stagesOpened,
                 carriedSync, boundEpoch, boundAtServerEpoch,
                 boundWhileAuthorized>>

(* Initiate and upload the DEK-encrypted multipart stage. *)
Stage ==
  /\ uploader = "stage"
  /\ stagesOpened < MaxStages
  /\ stage' = "complete"
  /\ stagesOpened' = stagesOpened + 1
  /\ uploader' = "ready"
  /\ UNCHANGED <<accessEpoch, writerAuthorized, plannedEpoch, carriedSync,
                 carriedSyncEpoch, boundEpoch, boundAtServerEpoch,
                 boundWhileAuthorized>>

(* Whether the request cites stale container/document heads, stale KEK targets,
   or a carried documentSync signed against an older access epoch. *)
AccessStateIsStale ==
  \/ plannedEpoch # accessEpoch
  \/ (carriedSync = "initial" /\ carriedSyncEpoch # accessEpoch)

(* Atomic server bind transaction. *)
Bind ==
  /\ uploader = "ready"
  /\ IF stage # "complete"
       THEN /\ uploader' = "failed"
            /\ UNCHANGED <<stage, boundEpoch, boundAtServerEpoch,
                           boundWhileAuthorized>>
       ELSE IF ServerChecksWriterAuth /\ ~writerAuthorized
       THEN /\ uploader' = "failed"
            /\ UNCHANGED <<stage, boundEpoch, boundAtServerEpoch,
                           boundWhileAuthorized>>
       ELSE IF ServerChecksAccessEpoch /\ AccessStateIsStale
       THEN /\ stage' = IF KeepStageOnRefusal THEN stage ELSE "promoted"
            /\ uploader' = IF ClientReplansOnStale THEN "stale" ELSE "failed"
            /\ UNCHANGED <<boundEpoch, boundAtServerEpoch,
                           boundWhileAuthorized>>
       ELSE /\ stage' = "promoted"
            /\ uploader' = "bound"
            /\ boundEpoch' = plannedEpoch
            /\ boundAtServerEpoch' = accessEpoch
            /\ boundWhileAuthorized' = writerAuthorized
  /\ UNCHANGED <<accessEpoch, writerAuthorized, stagesOpened, plannedEpoch,
                 carriedSync, carriedSyncEpoch>>

(* Evict the stale writer projection, fetch a fresh one, re-wrap the same DEK,
   drop any stale carried documentSync, and re-sign while keeping the stage. *)
Replan ==
  /\ uploader = "stale"
  /\ IF ~writerAuthorized
       THEN /\ uploader' = "failed"
            /\ UNCHANGED <<plannedEpoch, carriedSync>>
       ELSE /\ plannedEpoch' = accessEpoch
            /\ carriedSync' =
                 IF ClientDropsCarriedSyncOnReplan /\ carriedSync = "initial"
                   THEN "dropped"
                   ELSE carriedSync
            /\ uploader' = IF ClientReusesStage THEN "ready" ELSE "stage"
  /\ UNCHANGED <<accessEpoch, writerAuthorized, stage, stagesOpened,
                 carriedSyncEpoch, boundEpoch, boundAtServerEpoch,
                 boundWhileAuthorized>>

(* Concurrent container recite, group policy commit, KEK rotation, or link
   mutation advancing the access epoch, optionally revoking the writer. *)
RotateAccess(revoke) ==
  /\ accessEpoch < MaxEpoch
  /\ accessEpoch' = accessEpoch + 1
  /\ writerAuthorized' = IF revoke THEN FALSE ELSE writerAuthorized
  /\ UNCHANGED <<stage, stagesOpened, uploader, plannedEpoch, carriedSync,
                 carriedSyncEpoch, boundEpoch, boundAtServerEpoch,
                 boundWhileAuthorized>>

(* Authority revocation at the current access epoch (for example, principal
   policy or roster suspension before a container head changes). *)
RevokeWriter ==
  /\ writerAuthorized
  /\ writerAuthorized' = FALSE
  /\ UNCHANGED <<accessEpoch, stage, stagesOpened, uploader, plannedEpoch,
                 carriedSync, carriedSyncEpoch, boundEpoch, boundAtServerEpoch,
                 boundWhileAuthorized>>

(* Stage expiry between staging and promotion. *)
ExpireStage ==
  /\ stage = "complete"
  /\ stage' = "expired"
  /\ UNCHANGED <<accessEpoch, writerAuthorized, stagesOpened, uploader,
                 plannedEpoch, carriedSync, carriedSyncEpoch, boundEpoch,
                 boundAtServerEpoch, boundWhileAuthorized>>

Idle == UNCHANGED vars

Next ==
  \/ Plan \/ Stage \/ Bind \/ Replan
  \/ RotateAccess(FALSE) \/ RotateAccess(TRUE) \/ RevokeWriter
  \/ ExpireStage \/ Idle

(* Fairness covers only the uploader's own steps: no-brick forbids waiting
   on another device's write. *)
Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Plan) /\ WF_vars(Stage) /\ WF_vars(Bind) /\ WF_vars(Replan)

TypeOK ==
  /\ accessEpoch \in 1..MaxEpoch
  /\ writerAuthorized \in BOOLEAN
  /\ stage \in StageStates
  /\ stagesOpened \in 0..MaxStages
  /\ uploader \in UploaderStates
  /\ plannedEpoch \in 0..MaxEpoch
  /\ carriedSync \in CarriedSyncStates
  /\ carriedSyncEpoch \in 0..MaxEpoch
  /\ boundEpoch \in 0..MaxEpoch
  /\ boundAtServerEpoch \in 0..MaxEpoch
  /\ boundWhileAuthorized \in BOOLEAN

(* No binding ever commits with stale container KEK targets, stale manifest
   heads, or a stale carried documentSync. *)
BoundTargetsMatchCommittedEpoch ==
  uploader = "bound" =>
    /\ boundEpoch = boundAtServerEpoch
    /\ carriedSync = "initial" => carriedSyncEpoch = boundAtServerEpoch

(* A writer revoked before commit never binds, even after staging. *)
BoundOnlyWhileAuthorized ==
  uploader = "bound" => boundWhileAuthorized

(* Stale-access replans reuse the completed stage without re-uploading bytes. *)
StageReusedWithoutReupload == stagesOpened <= 1

(* A stage is promoted if and only if the bind committed. *)
PromotedStageMatchesBound == (stage = "promoted") <=> (uploader = "bound")

(* With finitely many concurrent rotations, the upload always terminates. *)
UploadSettles == <>[](uploader \in {"bound", "failed"})

(* While the writer stays authorized and the stage does not expire, concurrent
   access-state rotations never fail the upload: the uploader replans and binds
   by its own steps alone. *)
AuthorizedUnexpiredUploadBinds ==
  <>[]((writerAuthorized /\ stage # "expired") => uploader = "bound")
=============================================================================
