------------------------- MODULE MembershipRevision -------------------------
(* The membership list revision on the interest acknowledgement. A user's    *)
(* membership list changes on the server; a hinted change tells the user's   *)
(* open sockets to read it, and a socket misses the hints published while it *)
(* was closed. Each connect's acknowledgement is where a client brings the   *)
(* list up to date. A client that holds a list names its revision on its     *)
(* declaration, the gateway answers with the user's current revision, and    *)
(* the client applies the list it holds when the two are equal instead of    *)
(* reading it. A list stands for its own revision: equal revisions are equal *)
(* rows.                                                                     *)
(* Two rules make the answer a safe substitute for the read. The gateway     *)
(* reads the revision after the socket is routed for its user's hints, so a  *)
(* change is in the revision or reaches the socket as a hint. The client     *)
(* compares against the list it holds when it applies the answer, not the    *)
(* one it held when the answer arrived.                                      *)
EXTENDS Naturals, Sequences
CONSTANTS ReadAfterRouted, CompareWhenApplied, MaxChanges, MaxConnects
ASSUME {ReadAfterRouted, CompareWhenApplied} \subseteq BOOLEAN
ASSUME MaxChanges \in Nat /\ MaxConnects \in Nat

(* Two lists suffice: a change away and back returns to the first revision.  *)
Lists == {"a", "b"}
None == "none"

(* list: the server's current rows. sock: the gateway's side of the socket.  *)
(* declared: the revision the declaration named. answer: the revision the    *)
(* acknowledgement will carry. stream: frames sent and not yet received.     *)
(* queue: the client's refreshes, run one at a time. reading: the list a     *)
(* request in flight read. held: the list the client last applied, kept in   *)
(* memory. applied: the list in force on the client. snapshot: what another  *)
(* tab's running authorization query read. missed: an unhinted change (a     *)
(* removal) happened after the last read that could have seen it.            *)
VARIABLES list, sock, declared, answer, stream, connected, queue, reading,
          held, applied, snapshot, missed, changes, connects
vars == <<list, sock, declared, answer, stream, connected, queue, reading,
          held, applied, snapshot, missed, changes, connects>>
serverVars == <<list, snapshot, changes>>
socketVars == <<sock, declared, answer, connects>>
clientVars == <<connected, queue, reading, held, applied>>

Init ==
  /\ list = "a" /\ snapshot = None /\ changes = 0
  /\ sock = "closed" /\ declared = None /\ answer = None /\ connects = 0
  /\ stream = <<>> /\ connected = FALSE /\ queue = <<>> /\ reading = None
  /\ held = None /\ applied = None /\ missed = FALSE

Routed == sock # "closed"

(* A committed change. A hinted one is published to every socket routed for  *)
(* the user at that moment; a removal publishes no user-scoped hint.         *)
Change(v, hinted) ==
  /\ changes < MaxChanges /\ v # list
  /\ list' = v /\ changes' = changes + 1
  /\ stream' = IF hinted /\ Routed
                 THEN Append(stream, [type |-> "hint", rev |-> None])
                 ELSE stream
  /\ missed' = (missed \/ ~hinted)
  /\ UNCHANGED <<snapshot, socketVars, clientVars>>

(* The negative control's stale source: tabs of one session share a running  *)
(* authorization query, which read at a time unrelated to this socket.       *)
CaptureSnapshot ==
  /\ ~ReadAfterRouted /\ snapshot # list
  /\ snapshot' = list
  /\ UNCHANGED <<list, changes, socketVars, stream, clientVars, missed>>

Open ==
  /\ sock = "closed" /\ connects < MaxConnects
  /\ sock' = "routed" /\ connects' = connects + 1
  /\ UNCHANGED <<declared, answer, serverVars, stream, clientVars, missed>>

(* The full declaration names the revision of the list the client holds.     *)
Declare ==
  /\ sock = "routed"
  /\ sock' = "declared" /\ declared' = held
  /\ UNCHANGED <<answer, connects, serverVars, stream, clientVars, missed>>

(* The gateway's read for the acknowledgement. Only a declaration that named *)
(* a revision is answered with one, and a failed read answers with none.     *)
ReadRevision ==
  /\ sock = "declared"
  /\ sock' = "answered"
  /\ \/ /\ declared # None
        /\ answer' = list /\ missed' = FALSE
     \/ /\ declared # None /\ ~ReadAfterRouted /\ snapshot # None
        /\ answer' = snapshot /\ UNCHANGED missed
     \/ /\ answer' = None /\ UNCHANGED missed
  /\ UNCHANGED <<declared, connects, serverVars, stream, clientVars>>

Acknowledge ==
  /\ sock = "answered"
  /\ sock' = "acknowledged"
  /\ stream' = Append(stream, [type |-> "ack", rev |-> answer])
  /\ UNCHANGED <<declared, answer, connects, serverVars, clientVars, missed>>

(* The client receives the next frame. Each asks for a refresh; the          *)
(* acknowledgement's carries its revision, and seen is the list the client   *)
(* held when it arrived, which only the negative control compares with.      *)
Deliver ==
  /\ stream # <<>>
  /\ stream' = Tail(stream)
  /\ LET frame == Head(stream) IN
       /\ connected' = (connected \/ frame.type = "ack")
       /\ queue' = Append(queue, [rev |-> frame.rev, seen |-> held])
  /\ UNCHANGED <<reading, held, applied, serverVars, socketVars, missed>>

(* The next refresh, alone in the scope's exclusive section. A revision that *)
(* names the held list applies that list again; anything else reads.         *)
Refresh ==
  /\ queue # <<>> /\ reading = None
  /\ queue' = Tail(queue)
  /\ LET request == Head(queue)
         mine == IF CompareWhenApplied THEN held ELSE request.seen
     IN IF request.rev # None /\ request.rev = mine
          THEN /\ applied' = mine /\ held' = mine
               /\ UNCHANGED <<reading, missed>>
          ELSE /\ reading' = list /\ missed' = FALSE
               /\ UNCHANGED <<applied, held>>
  /\ UNCHANGED <<connected, serverVars, socketVars, stream>>

FinishRead ==
  /\ reading # None
  /\ applied' = reading /\ held' = reading /\ reading' = None
  /\ UNCHANGED <<connected, queue, serverVars, socketVars, stream, missed>>

(* The socket closes: frames in flight, and every hint published until the   *)
(* next socket is routed, are lost.                                          *)
Close ==
  /\ sock # "closed"
  /\ sock' = "closed" /\ declared' = None /\ answer' = None
  /\ stream' = <<>> /\ connected' = FALSE
  /\ UNCHANGED <<connects, queue, reading, held, applied, serverVars, missed>>

(* A restart, or another identity's scope: the held list was in memory.      *)
Restart ==
  /\ sock = "closed"
  /\ held # None \/ queue # <<>> \/ reading # None
  /\ held' = None /\ queue' = <<>> /\ reading' = None
  /\ UNCHANGED <<connected, applied, serverVars, socketVars, stream, missed>>

(* The bounds on changes and connects end every behavior.                    *)
Idle == UNCHANGED vars

Next ==
  \/ \E v \in Lists, hinted \in BOOLEAN : Change(v, hinted)
  \/ CaptureSnapshot \/ Open \/ Declare \/ ReadRevision \/ Acknowledge
  \/ Deliver \/ Refresh \/ FinishRead \/ Close \/ Restart \/ Idle

Spec == Init /\ [][Next]_vars

Frames == [type : {"hint", "ack"}, rev : Lists \cup {None}]
Requests == [rev : Lists \cup {None}, seen : Lists \cup {None}]

TypeOK ==
  /\ list \in Lists /\ snapshot \in Lists \cup {None}
  /\ sock \in {"closed", "routed", "declared", "answered", "acknowledged"}
  /\ declared \in Lists \cup {None} /\ answer \in Lists \cup {None}
  /\ stream \in Seq(Frames) /\ queue \in Seq(Requests)
  /\ connected \in BOOLEAN /\ missed \in BOOLEAN
  /\ reading \in Lists \cup {None}
  /\ held \in Lists \cup {None} /\ applied \in Lists \cup {None}
  /\ changes \in 0..MaxChanges /\ connects \in 0..MaxConnects

(* The held revision always names the list in force.                         *)
HeldListIsApplied == held # None => applied = held

(* An acknowledged client with nothing left to receive or run holds the      *)
(* server's list, unless a removal happened after the last read that could   *)
(* have seen it: that one waits for the next connect, as it did before.      *)
Settled ==
  /\ connected /\ stream = <<>> /\ queue = <<>> /\ reading = None
AcknowledgedClientIsCurrent == Settled /\ ~missed => applied = list
=============================================================================
