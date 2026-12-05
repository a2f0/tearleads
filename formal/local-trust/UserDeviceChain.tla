----------------------- MODULE UserDeviceChain -----------------------
EXTENDS FiniteSets, Naturals, Sequences

CONSTANTS Devices, Attacker, Root, None, MaxVersion, MaxDeviceVersion,
          CheckSignerActive, RootSignsSuccessors, CheckExpectedVersion,
          CheckKeysNeverReturn, CheckRemovalOpensEpoch, CheckSweepSessions,
          CheckSignInActive, CheckFinishSignInActive, CheckSubmittedActive,
          CheckCitation, CheckCheckpoint, CheckUserWrapTargetsHead,
          CheckPairingCommitment, CheckDeviceHeadroom
ASSUME /\ IsFiniteSet(Devices) /\ MaxVersion \in Nat \ {0}
       /\ MaxDeviceVersion \in Nat \ {0} /\ MaxDeviceVersion < MaxVersion
       /\ Attacker \notin Devices
       /\ Root \notin Devices \cup {Attacker}
       /\ None \notin Devices \cup {Attacker, Root}
       /\ {CheckSignerActive, RootSignsSuccessors, CheckExpectedVersion,
           CheckKeysNeverReturn, CheckRemovalOpensEpoch, CheckSweepSessions,
           CheckSignInActive, CheckFinishSignInActive, CheckSubmittedActive,
           CheckCitation, CheckCheckpoint, CheckUserWrapTargetsHead,
           CheckPairingCommitment, CheckDeviceHeadroom} \subseteq BOOLEAN

Versions == 1..MaxVersion
AllDevices == Devices \cup {Attacker}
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
          checkpoint,
          (* A sign-in challenge issued to a device, not yet verified.    *)
          pendingSignIn,
          (* Whether every user-key wrap made so far excludes devices     *)
          (* already removed at the time of wrapping.                     *)
          userWrapOk,
          (* A pending public-key pairing rendezvous (the committed key). *)
          pairing
vars == <<chain, wrapped, pending, sessions, artifact, checkpoint,
          pendingSignIn, userWrapOk, pairing>>

Latest == chain[Len(chain)]
EverIn(n) == UNION {chain[i].active : i \in 1..n}

Init ==
  /\ chain = <<>>
  /\ wrapped = [e \in Versions |-> {}]
  /\ pending = None
  /\ sessions = {}
  /\ artifact = None
  /\ checkpoint = 0
  /\ pendingSignIn = None
  /\ userWrapOk = TRUE
  /\ pairing = None

(* The root identity signs the first state, for the first device.         *)
Genesis(d) ==
  /\ chain = <<>>
  /\ chain' = <<[active |-> {d}, epoch |-> 1, signer |-> Root, base |-> 0]>>
  /\ wrapped' = [wrapped EXCEPT ![1] = {d}]
  /\ UNCHANGED <<pending, sessions, artifact, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

(* Whether `signer` may make this change to the state at version `base`.   *)
(* An active device signs for its own chain. The root may sign any        *)
(* successor, so losing every device is recoverable. A device's keys join *)
(* a chain once: a removed device does not come back.                     *)
Eligible(base, signer, kind, d) ==
  /\ base \in 1..Len(chain)
  /\ \/ signer = Root /\ RootSignsSuccessors
     \/ /\ signer \in Devices
        /\ (CheckSignerActive => signer \in chain[base].active)
        /\ (CheckDeviceHeadroom => base < MaxDeviceVersion)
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
  /\ (CheckDeviceHeadroom /\ signer # Root) => Len(chain) < MaxDeviceVersion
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
  /\ UNCHANGED <<pending, artifact, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

(* An author signs a successor of the head it read and holds it.          *)
Sign(signer, kind, d) ==
  /\ chain # <<>> /\ pending = None
  /\ Eligible(Len(chain), signer, kind, d)
  /\ pending' = [base |-> Len(chain), signer |-> signer, kind |-> kind,
                 device |-> d]
  /\ UNCHANGED <<chain, wrapped, sessions, artifact, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

(* The held state reaches the server, perhaps after another commit. The   *)
(* server stores one state per version: it refuses a successor of a state *)
(* that is no longer the head.                                            *)
SendSigned ==
  /\ pending # None
  /\ CheckExpectedVersion => pending.base = Len(chain)
  /\ Store(pending.base, pending.signer, pending.kind, pending.device)
  /\ pending' = None
  /\ UNCHANGED <<artifact, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

DropSigned ==
  /\ pending # None
  /\ pending' = None
  /\ UNCHANGED <<chain, wrapped, sessions, artifact, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

(* A device starts a sign-in challenge while active; another device may   *)
(* remove it before the verification request lands.                       *)
StartSignIn(d) ==
  /\ chain # <<>> /\ pendingSignIn = None
  /\ CheckSignInActive => d \in Latest.active
  /\ pendingSignIn' = d
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact, checkpoint,
                 userWrapOk, pairing>>

FinishSignIn ==
  /\ chain # <<>> /\ pendingSignIn # None
  /\ CheckFinishSignInActive => pendingSignIn \in Latest.active
  /\ sessions' = sessions \cup {pendingSignIn}
  /\ pendingSignIn' = None
  /\ UNCHANGED <<chain, wrapped, pending, artifact, checkpoint,
                 userWrapOk, pairing>>

DropSignIn ==
  /\ pendingSignIn # None
  /\ pendingSignIn' = None
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact, checkpoint,
                 userWrapOk, pairing>>

(* A device signs in atomically with its device key.                      *)
SignIn(d) ==
  /\ chain # <<>>
  /\ CheckSignInActive => d \in Latest.active
  /\ sessions' = sessions \cup {d}
  /\ UNCHANGED <<chain, wrapped, pending, artifact, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

(* A peer wraps a group or container key to this user's encryption key.   *)
WrapToUser(e) ==
  /\ chain # <<>>
  /\ e \in 1..Latest.epoch
  /\ CheckUserWrapTargetsHead => e = Latest.epoch
  /\ userWrapOk' = (userWrapOk /\
       \A d \in EverIn(Len(chain)) \ Latest.active : d \notin wrapped[e])
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact, checkpoint,
                 pendingSignIn, pairing>>

(* A new device starts a public-key pairing rendezvous with its key       *)
(* committed out-of-band; an active device approves it after verifying    *)
(* the commitment against the server-served public key. Without the       *)
(* commitment check, a dishonest rendezvous server can substitute         *)
(* `Attacker` for the committed `pairing` device.                         *)
StartPairing(d) ==
  /\ chain # <<>> /\ pairing = None
  /\ d \notin EverIn(Len(chain))
  /\ pairing' = d
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact, checkpoint,
                 pendingSignIn, userWrapOk>>

ApprovePairing(signer, d) ==
  /\ chain # <<>> /\ pairing # None
  /\ d \in {pairing, Attacker}
  /\ CheckPairingCommitment => d = pairing
  /\ Eligible(Len(chain), signer, "add", d)
  /\ Store(Len(chain), signer, "add", d)
  /\ pairing' = None
  /\ UNCHANGED <<pending, artifact, checkpoint, pendingSignIn, userWrapOk>>

CancelPairing ==
  /\ pairing # None
  /\ pairing' = None
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact, checkpoint,
                 pendingSignIn, userWrapOk>>

(* A device submits an artifact it signed, citing a state of the chain.   *)
(* The API accepts it from a device that is active now and was active in  *)
(* the state it cites.                                                    *)
Submit(d, cited) ==
  /\ cited \in 1..Len(chain)
  /\ CheckSubmittedActive => d \in Latest.active
  /\ CheckCitation => d \in chain[cited].active
  /\ artifact' = [device |-> d, cited |-> cited, at |-> Len(chain)]
  /\ UNCHANGED <<chain, wrapped, pending, sessions, checkpoint,
                 pendingSignIn, userWrapOk, pairing>>

(* A client is served some prefix of the chain, by a server that may be   *)
(* behind or dishonest, and keeps the longest it has verified.            *)
Read(n) ==
  /\ n \in 0..Len(chain)
  /\ CheckCheckpoint => n >= checkpoint
  /\ checkpoint' = n
  /\ UNCHANGED <<chain, wrapped, pending, sessions, artifact,
                 pendingSignIn, userWrapOk, pairing>>

Next ==
  \/ \E d \in Devices :
       Genesis(d) \/ SignIn(d) \/ StartSignIn(d) \/ StartPairing(d)
  \/ FinishSignIn \/ DropSignIn \/ CancelPairing
  \/ \E signer \in Signers, kind \in Kinds, d \in Devices :
       Commit(signer, kind, d) \/ Sign(signer, kind, d)
  \/ \E signer \in Signers, d \in AllDevices : ApprovePairing(signer, d)
  \/ SendSigned \/ DropSigned
  \/ \E e \in Versions : WrapToUser(e)
  \/ \E d \in Devices, cited \in Versions : Submit(d, cited)
  \/ \E n \in 0..MaxVersion : Read(n)
Spec == Init /\ [][Next]_vars

States == [active : SUBSET AllDevices, epoch : Versions, signer : Signers,
           base : 0..MaxVersion]

TypeOK ==
  /\ chain \in Seq(States) /\ Len(chain) <= MaxVersion
  /\ wrapped \in [Versions -> SUBSET AllDevices]
  /\ pending \in {None} \cup [base : Versions, signer : Signers,
                              kind : Kinds, device : Devices]
  /\ sessions \subseteq Devices
  /\ artifact \in {None} \cup [device : Devices, cited : Versions,
                               at : Versions]
  /\ checkpoint \in 0..MaxVersion
  /\ pendingSignIn \in {None} \cup Devices
  /\ userWrapOk \in BOOLEAN
  /\ pairing \in {None} \cup Devices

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

(* A recipient wrap targeting the user's current encryption key cannot be *)
(* unwrapped by any device already removed when the wrap was created.     *)
RemovedDevicesCannotOpenNewUserWraps == userWrapOk

(* A rendezvous pairing approval never enrolls an uncommitted attacker.   *)
PairedDevicesWereCommitted ==
  \A i \in 1..Len(chain) : Attacker \notin chain[i].active

(* Devices cannot spend versions reserved for root recovery: no device-   *)
(* signed state lands past MaxDeviceVersion, so before root spends        *)
(* headroom the chain always retains space for root recovery (#3619).     *)
RootHeadroomPreserved ==
  /\ \A i \in 1..Len(chain) :
       chain[i].signer # Root => i <= MaxDeviceVersion
  /\ (chain # <<>> /\ \A i \in 2..Len(chain) : chain[i].signer # Root) =>
       Len(chain) < MaxVersion

CheckpointsNeverRegress == [][checkpoint' >= checkpoint]_vars
======================================================================
