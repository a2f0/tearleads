----------------- MODULE DirectGrantKeyCurrency -----------------
EXTENDS Naturals

(* A folder `top` is shared directly with a user, and `leaf` lies in it.   *)
(* The user removes devices. Each removal gives the user a new key, and a  *)
(* removed device keeps every earlier one. The key of `top` stays wrapped  *)
(* for the user's old key until somebody gives `top` a new key.            *)
(*                                                                         *)
(* Two devices write in `leaf`. `capable` may write in `top` too, so it    *)
(* can give `top` a new key: an administrator, another writer, or a        *)
(* device that the user still has. `limited` was granted the leaf alone.   *)
(*                                                                         *)
(* RekeyBeforeWrite, LookAtDirectGrants, and RefuseMissingCitedDevices are *)
(* the production rules. The other three are rejected ones. Each has a     *)
(* negative control.                                                       *)
(*   RekeyBeforeWrite           a device that may, gives `top` a new key   *)
(*                              before it writes, once it knows of a       *)
(*                              removal.                                   *)
(*   LookAtDirectGrants         an administrator's device does so without  *)
(*                              having anything to write.                  *)
(*   RefuseMissingCitedDevices  HTTP 404 or an empty device chain for a    *)
(*                              cited userDeviceStateHash is refused with  *)
(*                              a security incident and never pinned.      *)
(*   WaitForRekey               nobody writes until `top` has a new key.   *)
(*   HoldWriteAfterRefusal      a device that may give `top` a new key,    *)
(*                              but is refused, does not write either.     *)
(*   RefuseStaleReads           a device does not read below an outdated   *)
(*                              wrap.                                      *)
(*                                                                         *)
(* Fairness follows NoBrickedDevice: a device's progress may depend on its *)
(* own steps only. Signatures, ciphertext and policies are abstracted.     *)
CONSTANTS MaxUserEpoch, RekeyBeforeWrite, LookAtDirectGrants, WaitForRekey,
          HoldWriteAfterRefusal, RefuseStaleReads, RefuseMissingCitedDevices

ASSUME /\ MaxUserEpoch \in Nat \ {0, 1}
       /\ RekeyBeforeWrite \in BOOLEAN
       /\ LookAtDirectGrants \in BOOLEAN
       /\ WaitForRekey \in BOOLEAN
       /\ HoldWriteAfterRefusal \in BOOLEAN
       /\ RefuseStaleReads \in BOOLEAN
       /\ RefuseMissingCitedDevices \in BOOLEAN

Epochs == 1..MaxUserEpoch
Writers == {"capable", "limited"}
CitedFetchStates == {"idle", "missing", "refused", "pinned"}

VARIABLES userEpoch,  \* the user's current key; removed devices hold the earlier ones
          topEpoch,   \* current key of `top`
          topWrap,    \* key of `top` -> user key it was wrapped for (0 = unminted)
          leafEpoch,  \* current key of `leaf`
          leafPin,    \* key of `leaf` -> key of `top` it was wrapped for (0 = unminted)
          known,      \* device -> newest user key it has heard of
          refusedAt,  \* device -> user key at which its attempt was refused (0 = never)
          canRekey,   \* whether `capable` can complete a new key for `top`
          wants,      \* whether `capable` has anything to write
          avoidableExposure, \* a device wrote for a removed device though it could tell and act
          citedFetch,        \* lifecycle of a 404/empty fetch for a cited userDeviceStateHash
          incidentRecorded,  \* refusal of missing cited devices recorded a security incident
          unvouchedPinned    \* an unvouched identity was pinned despite missing cited devices

vars == <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, known, refusedAt,
          canRekey, wants, avoidableExposure, citedFetch,
          incidentRecorded, unvouchedPinned>>

TypeOK ==
  /\ userEpoch \in Epochs
  /\ topEpoch \in Epochs
  /\ topWrap \in [Epochs -> 0..MaxUserEpoch]
  /\ leafEpoch \in Epochs
  /\ leafPin \in [Epochs -> 0..MaxUserEpoch]
  /\ known \in [Writers -> Epochs]
  /\ refusedAt \in [Writers -> 0..MaxUserEpoch]
  /\ canRekey \in BOOLEAN
  /\ wants \in BOOLEAN
  /\ avoidableExposure \in BOOLEAN
  /\ citedFetch \in CitedFetchStates
  /\ incidentRecorded \in BOOLEAN
  /\ unvouchedPinned \in BOOLEAN

(* `canRekey` is FALSE where an honest server and an honest user still     *)
(* leave the device unable to finish: it cannot vouch for the user's       *)
(* identity, say. Nothing in the model ever changes that.                  *)
Init ==
  /\ userEpoch = 1
  /\ topEpoch = 1
  /\ topWrap = [e \in Epochs |-> IF e = 1 THEN 1 ELSE 0]
  /\ leafEpoch = 1
  /\ leafPin = [e \in Epochs |-> IF e = 1 THEN 1 ELSE 0]
  /\ known = [w \in Writers |-> 1]
  /\ refusedAt = [w \in Writers |-> 0]
  /\ canRekey \in BOOLEAN
  /\ wants \in BOOLEAN
  /\ avoidableExposure = FALSE
  /\ citedFetch = "idle"
  /\ incidentRecorded = FALSE
  /\ unvouchedPinned = FALSE

LeafCurrent == leafPin[leafEpoch] = topEpoch

(* One key of a folder opens every earlier one through its sealed keyring, *)
(* and a key of `top` opens the keys of `leaf` that were wrapped for it.   *)
RemovedReachesTop ==
  {e \in 1..topEpoch : \E k \in e..topEpoch : topWrap[k] < userEpoch}
RemovedReachesLeaf ==
  {e \in 1..leafEpoch : \E k \in e..leafEpoch : leafPin[k] \in RemovedReachesTop}

(* The removal cannot carry new folder keys: the user may only read `top`. *)
RemoveDevice ==
  /\ userEpoch < MaxUserEpoch
  /\ userEpoch' = userEpoch + 1
  /\ UNCHANGED <<topEpoch, topWrap, leafEpoch, leafPin, known, refusedAt,
                 canRekey, wants, avoidableExposure, citedFetch,
                 incidentRecorded, unvouchedPinned>>

(* A device reads the newest state of the user's devices. It may be late,  *)
(* and a server may keep the news from it, so safety never assumes this.   *)
Hear(w) ==
  /\ known[w] < userEpoch
  /\ known' = [known EXCEPT ![w] = userEpoch]
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, refusedAt,
                 canRekey, wants, avoidableExposure, citedFetch,
                 incidentRecorded, unvouchedPinned>>

KnowsOfStaleWrap(w) == known[w] > topWrap[topEpoch]

HasReasonToRekey == (RekeyBeforeWrite /\ wants) \/ LookAtDirectGrants

(* The API takes a new key only if it is wrapped for the current user key. *)
(* The leaf is granted by itself, so its own writers repair it, and no     *)
(* folder between the two has to be carried.                               *)
RekeyTop ==
  /\ HasReasonToRekey
  /\ canRekey
  /\ KnowsOfStaleWrap("capable")
  /\ known["capable"] = userEpoch
  /\ topEpoch' = topEpoch + 1
  /\ topWrap' = [topWrap EXCEPT ![topEpoch + 1] = userEpoch]
  /\ UNCHANGED <<userEpoch, leafEpoch, leafPin, known, refusedAt, canRekey,
                 wants, avoidableExposure, citedFetch,
                 incidentRecorded, unvouchedPinned>>

RekeyRefused ==
  /\ HasReasonToRekey
  /\ ~canRekey
  /\ KnowsOfStaleWrap("capable")
  /\ refusedAt["capable"] < known["capable"]
  /\ refusedAt' = [refusedAt EXCEPT !["capable"] = known["capable"]]
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, known,
                 canRekey, wants, avoidableExposure, citedFetch,
                 incidentRecorded, unvouchedPinned>>

(* Public parent wrapping: the leaf's writer needs only the public key of  *)
(* `top`, which InaccessibleIntermediateRepair covers.                     *)
RepairLeaf(w) ==
  /\ ~LeafCurrent
  /\ leafEpoch' = leafEpoch + 1
  /\ leafPin' = [leafPin EXCEPT ![leafEpoch + 1] = topEpoch]
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, known, refusedAt, canRekey,
                 wants, avoidableExposure, citedFetch,
                 incidentRecorded, unvouchedPinned>>

OwesRekey(w) ==
  /\ RekeyBeforeWrite
  /\ w = "capable"
  /\ KnowsOfStaleWrap(w)
  /\ HoldWriteAfterRefusal \/ refusedAt[w] < known[w]

WriteAccepts(w) ==
  /\ LeafCurrent
  /\ ~OwesRekey(w)
  /\ WaitForRekey => ~KnowsOfStaleWrap(w)

CouldHaveAvoided(w) ==
  /\ w = "capable"
  /\ canRekey
  /\ KnowsOfStaleWrap(w)

Write(w) ==
  /\ w = "capable" => wants
  /\ WriteAccepts(w)
  /\ avoidableExposure' =
       (avoidableExposure \/ (leafEpoch \in RemovedReachesLeaf /\ CouldHaveAvoided(w)))
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, known,
                 refusedAt, canRekey, wants, citedFetch,
                 incidentRecorded, unvouchedPinned>>

(* A verified folder cites a user's userDeviceStateHash, and the server    *)
(* answers with HTTP 404 or an empty device chain (no verified history).   *)
FetchCitedDevicesMissing ==
  /\ citedFetch = "idle"
  /\ citedFetch' = "missing"
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, known,
                 refusedAt, canRekey, wants, avoidableExposure,
                 incidentRecorded, unvouchedPinned>>

(* With RefuseMissingCitedDevices, `check_named_devices` refuses the       *)
(* missing chain as a hash mismatch and `record_refusal` records a         *)
(* security incident without pinning an unvouched identity.                *)
RefuseMissingCitedFetch ==
  /\ citedFetch = "missing"
  /\ RefuseMissingCitedDevices
  /\ citedFetch' = "refused"
  /\ incidentRecorded' = TRUE
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, known,
                 refusedAt, canRekey, wants, avoidableExposure,
                 unvouchedPinned>>

(* Without RefuseMissingCitedDevices, the missing-chain response is not    *)
(* refused as a keying mismatch: no security incident is recorded and the  *)
(* unvouched identity can be pinned.                                       *)
AcceptMissingCitedFetch ==
  /\ citedFetch = "missing"
  /\ ~RefuseMissingCitedDevices
  /\ citedFetch' = "pinned"
  /\ unvouchedPinned' = TRUE
  /\ UNCHANGED <<userEpoch, topEpoch, topWrap, leafEpoch, leafPin, known,
                 refusedAt, canRekey, wants, avoidableExposure,
                 incidentRecorded>>

Next ==
  \/ RemoveDevice
  \/ \E w \in Writers : Hear(w) \/ RepairLeaf(w) \/ Write(w)
  \/ RekeyTop
  \/ RekeyRefused
  \/ FetchCitedDevicesMissing
  \/ RefuseMissingCitedFetch
  \/ AcceptMissingCitedFetch
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

(* Safety: what the removed device can open was written by a device that   *)
(* had not heard of the removal or could not give `top` a new key.         *)
NoAvoidableExposure == ~avoidableExposure

(* A reader cannot give `top` a new key. The user's remaining devices hold *)
(* the earlier keys too, so an outdated wrap still opens for them.         *)
HonestReadsAvailable ==
  RefuseStaleReads => topWrap[topEpoch] = userEpoch

(* Settling an HTTP 404 or empty device chain for a cited                  *)
(* userDeviceStateHash must record a security incident and never pin an    *)
(* unvouched identity.                                                     *)
MissingCitedDevicesRecordIncident ==
  citedFetch \in {"refused", "pinned"} => incidentRecorded

NoUnvouchedPinOnMissingDevices ==
  citedFetch # "pinned" /\ ~unvouchedPinned

(* No-brick for writes. Each device gets here by its own steps, whatever   *)
(* the other one does or never does again.                                 *)
LimitedNeverStuck ==
  (WF_vars(Hear("limited")) /\ WF_vars(RepairLeaf("limited")))
    => []<>WriteAccepts("limited")
CapableNeverStuck ==
  (/\ wants
   /\ WF_vars(Hear("capable"))
   /\ WF_vars(RepairLeaf("capable"))
   /\ WF_vars(RekeyTop)
   /\ WF_vars(RekeyRefused))
    => []<>WriteAccepts("capable")

(* How long the exposure lasts does depend on another device. That is a    *)
(* bound on secrecy, and nobody waits for it.                              *)
KeyLookEndsExposure ==
  (canRekey /\ WF_vars(Hear("capable")) /\ WF_vars(RekeyTop))
    => <>[](topWrap[topEpoch] = userEpoch)

=============================================================================
