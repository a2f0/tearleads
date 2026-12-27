-------------------- MODULE DurableIdentityBinding --------------------
EXTENDS FiniteSets, Naturals

CONSTANTS Domains, Users, Fingerprints, None, CheckReverseBinding, CheckPinCompare,
          CheckAdmissionProvenance, RaiseProvenanceOnly, HoldBeforeVerify
ASSUME /\ IsFiniteSet(Domains) /\ IsFiniteSet(Users) /\ IsFiniteSet(Fingerprints)
       /\ None \notin Users \cup Fingerprints
       /\ {CheckReverseBinding, CheckPinCompare, CheckAdmissionProvenance,
           RaiseProvenanceOnly, HoldBeforeVerify} \subseteq BOOLEAN

(* How the device came to trust a pin: "observed" is the first server     *)
(* answer for a user signed state references, "link" an independently     *)
(* exchanged identity link, "self" this device's own local keys.          *)
Provenances == {"observed", "link", "self"}
Rank(p) == CASE p = "self" -> 3 [] p = "link" -> 2 [] p = "observed" -> 1
                [] OTHER -> 0
AdmittingProvenances == {"link", "self"}

VARIABLES pins, acknowledged, provenance, admitted,
          held, orgObservedPins, verifiedOrgUsers
vars == <<pins, acknowledged, provenance, admitted,
          held, orgObservedPins, verifiedOrgUsers>>

Init ==
  /\ pins = [d \in Domains |-> [u \in Users |-> None]]
  /\ acknowledged = [d \in Domains |-> [f \in Fingerprints |-> None]]
  /\ provenance = [d \in Domains |-> [u \in Users |-> None]]
  /\ admitted = [d \in Domains |-> {}]
  /\ held = [d \in Domains |-> [u \in Users |-> None]]
  /\ orgObservedPins = [d \in Domains |-> [u \in Users |-> None]]
  /\ verifiedOrgUsers = [d \in Domains |-> {}]

(* One atomic durable compare-or-insert of fingerprint f for user u with   *)
(* candidate provenance p. Without the compare, a candidate presenting     *)
(* another key replaces a verified pin. A verified pin ("link" or "self")  *)
(* may supersede an unverified "observed" pin for the same user or evict   *)
(* an unverified "observed" pin holding the same fingerprint for another   *)
(* user. Matching keys keep the stored row and only raise its provenance;  *)
(* verified pins never change and never lower provenance.                  *)
PinCompare(d, u, f, p) ==
  /\ CheckPinCompare =>
       (pins[d][u] \in {None, f}
        \/ (provenance[d][u] = "observed" /\ p \in AdmittingProvenances))
  /\ ~CheckReverseBinding \/
       (\A other \in Users :
          (pins[d][other] = f /\ other # u) =>
            (provenance[d][other] = "observed" /\ p \in AdmittingProvenances))
  /\ LET evict(other) ==
           CheckReverseBinding /\ other # u /\ pins[d][other] = f
             /\ provenance[d][other] = "observed" /\ p \in AdmittingProvenances
         nextProv ==
           IF RaiseProvenanceOnly /\ pins[d][u] = f /\ Rank(p) <= Rank(provenance[d][u])
             THEN provenance[d][u] ELSE p
         clearOrg(other) ==
           nextProv \in AdmittingProvenances
             /\ (other = u \/ (CheckReverseBinding /\ orgObservedPins[d][other] = f))
     IN
     /\ pins' = [pins EXCEPT ![d] =
          [x \in Users |->
            IF x = u THEN f
            ELSE IF evict(x) THEN None
            ELSE pins[d][x]]]
     /\ provenance' = [provenance EXCEPT ![d] =
          [x \in Users |->
            IF x = u THEN nextProv
            ELSE IF evict(x) THEN None
            ELSE provenance[d][x]]]
     /\ held' = [held EXCEPT ![d][u] = None]
     /\ orgObservedPins' = [orgObservedPins EXCEPT ![d] =
          [x \in Users |->
            IF clearOrg(x) THEN None ELSE orgObservedPins[d][x]]]
     /\ verifiedOrgUsers' = [verifiedOrgUsers EXCEPT ![d] =
          {x \in verifiedOrgUsers[d] : ~clearOrg(x)}]

(* A login pins the user's own local keys, then publishes the session.    *)
Login(d, u, f) ==
  /\ acknowledged[d][f] \in {None, u}
  /\ PinCompare(d, u, f, "self")
  /\ acknowledged' = [acknowledged EXCEPT ![d][f] = u]
  /\ UNCHANGED admitted

(* A server answer for a referenced user pins as observed; a verified     *)
(* identity link pins as link. Neither publishes a session.               *)
Resolve(d, u, f, p) ==
  /\ p \in {"observed", "link"}
  /\ PinCompare(d, u, f, p)
  /\ UNCHANGED <<acknowledged, admitted>>

(* Peer warmup fetches an unknown user's identity. With HoldBeforeVerify,  *)
(* the candidate stays in volatile `held` state until verified signed      *)
(* state vouches for it; without it, warmup writes unverified directly to  *)
(* `orgObservedPins`.                                                      *)
WarmupFetch(d, u, f) ==
  /\ pins[d][u] = None
  /\ orgObservedPins[d][u] = None
  /\ held[d][u] = None
  /\ IF HoldBeforeVerify THEN
       /\ held' = [held EXCEPT ![d][u] = f]
       /\ UNCHANGED <<pins, acknowledged, provenance, admitted,
                      orgObservedPins, verifiedOrgUsers>>
     ELSE
       /\ ~CheckReverseBinding \/
            (\A other \in Users :
               other # u => pins[d][other] # f /\ orgObservedPins[d][other] # f)
       /\ orgObservedPins' = [orgObservedPins EXCEPT ![d][u] = f]
       /\ UNCHANGED <<pins, acknowledged, provenance, admitted,
                      held, verifiedOrgUsers>>

(* Verified signed state vouches for a held warmup candidate, promoting it *)
(* to `orgObservedPins` and recording `u` in `verifiedOrgUsers`.           *)
VerifyHeld(d, u) ==
  /\ held[d][u] # None
  /\ pins[d][u] = None
  /\ orgObservedPins[d][u] = None
  /\ ~CheckReverseBinding \/
       (\A other \in Users :
          other # u =>
            pins[d][other] # held[d][u] /\ orgObservedPins[d][other] # held[d][u])
  /\ orgObservedPins' = [orgObservedPins EXCEPT ![d][u] = held[d][u]]
  /\ held' = [held EXCEPT ![d][u] = None]
  /\ verifiedOrgUsers' = [verifiedOrgUsers EXCEPT ![d] = @ \cup {u}]
  /\ UNCHANGED <<pins, acknowledged, provenance, admitted>>

(* Unvouched or contradicted warmup candidate is discarded without writing *)
(* `orgObservedPins`.                                                      *)
RejectHeld(d, u) ==
  /\ held[d][u] # None
  /\ held' = [held EXCEPT ![d][u] = None]
  /\ UNCHANGED <<pins, acknowledged, provenance, admitted,
                 orgObservedPins, verifiedOrgUsers>>

(* Direct admission and new roster enrollment require link/self pins.    *)
(* Existing-member chain admission is separate in MemberIdentityChain;    *)
(* it never raises pin provenance or authorizes automatic new enrollment. *)
Admit(d, u) ==
  /\ pins[d][u] # None
  /\ CheckAdmissionProvenance => provenance[d][u] \in AdmittingProvenances
  /\ admitted' = [admitted EXCEPT ![d] = @ \cup {u}]
  /\ UNCHANGED <<pins, acknowledged, provenance, held, orgObservedPins, verifiedOrgUsers>>

(* Loss of session state discards volatile acknowledgments and held warmup *)
(* entries, while durable global and organization-observed pins survive.   *)
Reboot ==
  /\ acknowledged' = [d \in Domains |-> [f \in Fingerprints |-> None]]
  /\ held' = [d \in Domains |-> [u \in Users |-> None]]
  /\ UNCHANGED <<pins, provenance, admitted, orgObservedPins, verifiedOrgUsers>>

Next ==
  \/ Reboot
  \/ \E d \in Domains, u \in Users, f \in Fingerprints :
       \/ Login(d, u, f)
       \/ \E p \in {"observed", "link"} : Resolve(d, u, f, p)
       \/ WarmupFetch(d, u, f)
  \/ \E d \in Domains, u \in Users :
       \/ Admit(d, u)
       \/ VerifyHeld(d, u)
       \/ RejectHeld(d, u)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pins \in [Domains -> [Users -> Fingerprints \cup {None}]]
  /\ acknowledged \in [Domains -> [Fingerprints -> Users \cup {None}]]
  /\ provenance \in [Domains -> [Users -> Provenances \cup {None}]]
  /\ admitted \in [Domains -> SUBSET Users]
  /\ held \in [Domains -> [Users -> Fingerprints \cup {None}]]
  /\ orgObservedPins \in [Domains -> [Users -> Fingerprints \cup {None}]]
  /\ verifiedOrgUsers \in [Domains -> SUBSET Users]
  /\ \A d \in Domains, u \in Users : (pins[d][u] = None) = (provenance[d][u] = None)

SigningFingerprintsHaveOneUser ==
  \A d \in Domains, u \in Users, other \in Users :
    (pins[d][u] # None /\ pins[d][u] = pins[d][other]) => u = other

(* Organization-scoped observed pins also bind each signing fingerprint to *)
(* at most one user within a trust domain.                                 *)
OrgObservedFingerprintsHaveOneUser ==
  \A d \in Domains, u \in Users, other \in Users :
    (orgObservedPins[d][u] # None /\ orgObservedPins[d][u] = orgObservedPins[d][other]) => u = other

PublishedSessionsMatchPins ==
  \A d \in Domains, f \in Fingerprints :
    acknowledged[d][f] # None => pins[d][acknowledged[d][f]] = f

(* Every admitted user is pinned by a link or this device's own keys.     *)
AdmittedUsersAreLinked ==
  \A d \in Domains : \A u \in admitted[d] : provenance[d][u] \in AdmittingProvenances

(* Every persisted organization-scoped observed pin was verified before   *)
(* storage rather than written directly on warmup fetch.                  *)
OrgObservedPinsAreVerified ==
  \A d \in Domains, u \in Users :
    orgObservedPins[d][u] # None => u \in verifiedOrgUsers[d]

PinsNeverChange ==
  [][\A d \in Domains, u \in Users :
       /\ (provenance[d][u] \in AdmittingProvenances => pins'[d][u] = pins[d][u])
       /\ (provenance[d][u] = "observed" /\ provenance'[d][u] = "observed" =>
             pins'[d][u] = pins[d][u])]_vars

ProvenanceOnlyRises ==
  [][\A d \in Domains, u \in Users :
       (provenance[d][u] \in AdmittingProvenances \/ provenance'[d][u] # None) =>
         Rank(provenance'[d][u]) >= Rank(provenance[d][u])]_vars
======================================================================
