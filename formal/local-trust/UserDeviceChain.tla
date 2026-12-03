----------------------- MODULE UserDeviceChain -----------------------
EXTENDS FiniteSets, Naturals, Sequences

CONSTANTS Devices, Root, None, MaxVersion,
          CheckSignerActive, RootSignsSuccessors, CheckExpectedVersion,
          CheckKeysNeverReturn, CheckRemovalOpensEpoch, CheckSweepSessions,
          CheckSignInActive, CheckSubmittedActive, CheckCitation,
          CheckCheckpoint
ASSUME /\ IsFiniteSet(Devices) /\ MaxVersion \in Nat \ {0}
       /\ Root \notin Devices /\ None \notin Devices \cup {Root}
       /\ {CheckSignerActive, RootSignsSuccessors, CheckExpectedVersion,
           CheckKeysNeverReturn, CheckRemovalOpensEpoch, CheckSweepSessions,
           CheckSignInActive, CheckSubmittedActive, CheckCitation,
           CheckCheckpoint} \subseteq BOOLEAN

Versions == 1..MaxVersion
Signers == Devices \cup {Root}
Kinds == {"add", "remove"}

(* One user's chain as the server stores it. Each state names the devices *)
(* it holds active, its key epoch, who signed it, and the version it was  *)
(* built on, which stands for the previous state's hash.                  *)
VARIABLES chain,
          (* wrapped[e]: the devices key epoch e was ever wrapped to.     *)
          wrapped,
          (* A state an author signed against an earlier head and has not *)
          (* yet sent: another install's commit may land first.           *)
          pending,
          (* The devices with a live session.                             *)
          sessions,
          (* The last access event or write header the API accepted.      *)
          artifact,
          (* The chain length one client has verified and stored.         *)
          checkpoint
vars == <<chain, wrapped, pending, sessions, artifact, checkpoint>>

Latest == chain[Len(chain)]
EverIn(n) == UNION {chain[i].active : i \in 1..n}

Init ==
  /\ chain = <<>>
  /\ wrapped = [e \in Versions |-> {}]
  /\ pending = None
  /\ sessions = {}
  /\ artifact = None
  /\ checkpoint = 0

(* The root identity signs the first state, for the first device.         *)
Genesis(d) ==
  /\ chain = <<>>
  /\ chain' = <<[active |-> {d}, epoch |-> 1, signer |-> Root, base |-> 0]>>
  /\ wrapped' = [wrapped EXCEPT ![1] = {d}]
  /\ UNCHANGED <<pending, sessions, artifact, checkpoint>>

(* Whether `signer` may make this change to the state at version `base`.   *)
(* An active device signs for its own chain. The root may sign any        *)
(* successor, so losing every device is recoverable. A device's keys join *)
(* a chain once: a removed device does not come back.                     *)
Eligible(base, signer, kind, d) ==
  /\ base \in 1..Len(chain)
  /\ \/ signer = Root /\ RootSignsSuccessors
     \/ signer \in Devices /\ (CheckSignerActive => signer \in chain[base].active)
  /\ kind = "add" =>
       /\ d \notin chain[base].active
       /\ CheckKeysNeverReturn => d \notin EverIn(base)
  /\ kind = "remove" => d \in chain[base].active

(* The state a change makes of the state at `base`. A removal opens a new *)
(* key epoch, which the removed device's key never unwraps.               *)
Successor(base, signer, kind, d) ==
  LET old == chain[base] IN
  [active |-> IF kind = "add" THEN old.active \cup {d} ELSE old.active \ {d},
   epoch |-> IF kind = "remove" /\ CheckRemovalOpensEpoch
               THEN old.epoch + 1 ELSE old.epoch,
   signer |-> signer,
   base |-> base]

(* The server stores a state, wraps its key epoch to whoever the state    *)
(* newly entitles, and ends the sessions of a device it removes.          *)
Store(base, signer, kind, d) ==
  LET next == Successor(base, signer, kind, d) IN
  /\ Len(chain) < MaxVersion
  /\ chain' = Append(chain, next)
  /\ wrapped' = [wrapped EXCEPT ![next.epoch] =
       IF kind = "add" THEN @ \cup {d}
       ELSE IF next.epoch = chain[base].epoch THEN @ ELSE next.active]
  /\ sessions' = IF kind = "remove" /\ CheckSweepSessions
                   THEN sessions \ {d} ELSE sessions

(* An author reads the head, signs its successor, and the server stores   *)
(* it at once.                                                            *)
Commit(signer, kind, d) ==
  /\ chain # <<>>
  /\ Eligible(Len(chain), signer, kind, d)
  /\ Store(Len(chain), signer, kind, d)
  /\ UNCHANGED <<pending, artifact, checkpoint>>

(* An author signs a successor of the head it read and holds it.          *)
Sign(signer, kind, d) ==
  /\ chain # <<>> /\ pending = None
  /\ Eligible(Len(chain), signer, kind, d)
  /\ pending' = [base |-> Len(chain), signer |-> signer, kind |-> kind,
                 device |-> d]
  /\ UNCHANGED <<chain, wrapped, sessions, artifact, checkpoint>>

(* The held state reaches the server, perhaps after another commit. The   *)
(* server stores one state per version: it refuses a successor of a state *)
(* that is no longer the head.                                            *)
SendSigned ==
  /\ pending # None
  /\ CheckExpectedVersion => pending.base = Len(chain)
  /\ Store(pending.base, pending.signer, pending.kind, pending.device)
  /\ pending' = None
  /\ UNCHANGED <<artifact, checkpoint>>

DropSigned ==
  /\ pending # None
  /\ pending' = None
  /\ UNCHANGED <<chain, wrapped, sessions, artifact, checkpoint>>

(* A device signs in with its device key.                                 *)
SignIn(d) ==
  /\ chain # <<>>
  /\ CheckSignInActive => d \in Latest.active
  /\ sessions' = sessions \cup {d}
  /\ UNCHANGED <<chain, wrapped, pending, artifact, checkpoint>>

(* A device submits an artifact it signed, citing a state of the chain.   *)
(* The API accepts it from a device that is active now and was active in  *)
(* the state it cites.                                                    *)
Submit(d, cited) ==
  /\ cited \in 1..Len(chain)
  /\ CheckSubmittedActive => d \in Latest.active
  /\ CheckCitation => d \in chain[cited].active
  /\ artifact' = [device |-> d, cited |-> cited, at |-> Len(chain)]
  /\ UNCHANGED <<chain, wrapped, pending, sessions, checkpoint>>

(* A client is served some prefix of the chain, by a server that may be   *)
(* behind or dishonest, and keeps the longest it has verified.            *)
Read(n) ==
  /\ n \in 0..Len(chain)
  /\ CheckCheckpoint => n >= checkpoint
  /\ checkpoint' = n
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact>>

Next ==
  \/ \E d \in Devices : Genesis(d) \/ SignIn(d)
  \/ \E signer \in Signers, kind \in Kinds, d \in Devices :
       Commit(signer, kind, d) \/ Sign(signer, kind, d)
  \/ SendSigned \/ DropSigned
  \/ \E d \in Devices, cited \in Versions : Submit(d, cited)
  \/ \E n \in 0..MaxVersion : Read(n)
Spec == Init /\ [][Next]_vars

States == [active : SUBSET Devices, epoch : Versions, signer : Signers,
           base : 0..MaxVersion]

TypeOK ==
  /\ chain \in Seq(States) /\ Len(chain) <= MaxVersion
  /\ wrapped \in [Versions -> SUBSET Devices]
  /\ pending \in {None} \cup [base : Versions, signer : Signers,
                              kind : Kinds, device : Devices]
  /\ sessions \subseteq Devices
  /\ artifact \in {None} \cup [device : Devices, cited : Versions,
                               at : Versions]
  /\ checkpoint \in 0..MaxVersion

(* Each state was built on the one before it: no version holds two.       *)
StatesFormOneChain == \A i \in 1..Len(chain) : chain[i].base = i - 1

(* The root signs the first state; after it, the root or a device the     *)
(* previous state held active.                                            *)
SignersWereAuthorized ==
  \A i \in 1..Len(chain) :
    \/ chain[i].signer = Root
    \/ i > 1 /\ chain[i].signer \in chain[i - 1].active

RemovedDevicesNeverReturn ==
  \A i, j, k \in 1..Len(chain) :
    i < j /\ j < k =>
      \A d \in chain[i].active \ chain[j].active : d \notin chain[k].active

(* A device the chain dropped cannot unwrap the current key epoch.        *)
RemovedDevicesCannotOpenHead ==
  chain # <<>> =>
    \A d \in EverIn(Len(chain)) \ Latest.active : d \notin wrapped[Latest.epoch]

SessionsBelongToActiveDevices ==
  sessions \subseteq (IF chain = <<>> THEN {} ELSE Latest.active)

(* An accepted artifact's device was active when it was accepted and in   *)
(* the state it cites. The second half keeps holding as the chain grows,  *)
(* so what a device signed before its removal still verifies.             *)
AcceptedArtifactsWereSignedByActiveDevices ==
  artifact # None =>
    /\ artifact.device \in chain[artifact.at].active
    /\ artifact.device \in chain[artifact.cited].active

(* While a device key that never joined the chain remains, the root can   *)
(* add it, whatever the active devices are, even none.                    *)
RootCanAlwaysAddADevice ==
  (chain # <<>> /\ Devices \ EverIn(Len(chain)) # {}) =>
    \E d \in Devices : Eligible(Len(chain), Root, "add", d)

CheckpointsNeverRegress == [][checkpoint' >= checkpoint]_vars
======================================================================
