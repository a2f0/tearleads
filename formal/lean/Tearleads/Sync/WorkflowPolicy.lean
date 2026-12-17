import Tearleads.Sync.HttpSlotAdmission

/-!
# Workflow execution policies

Models `admit_workflow` in
`packages/core/crates/tearleads-client/src/sync/workflow_policy.rs`. Every
remote workflow declares one policy, which says whether it needs a slot, what it
may run beside, and whether it sends the session. The slot rules are those of
`Tearleads.Sync.HttpSlotAdmission`.

The theorems hold for any pool size, lease, set of active operations, session
standing, and clock reading.
-/

namespace Tearleads.Sync

/-- How one foreground workflow may run. Mirrors `WorkflowExecutionPolicy`. -/
inductive WorkflowPolicy where
  | localOnly
  | foregroundConcurrent (requiresSession storesRows : Bool)
  | foregroundExclusive (requiresSession : Bool)
  | preemptAll
  deriving DecidableEq, Repr

/-- Mirrors `WorkflowExecutionPolicy::requires_session`. -/
def WorkflowPolicy.requiresSession : WorkflowPolicy → Bool
  | .localOnly => false
  | .foregroundConcurrent requiresSession _ => requiresSession
  | .foregroundExclusive requiresSession => requiresSession
  | .preemptAll => true

/-- Class of the workflow's requests, or `none` if it sends none. Mirrors
`WorkflowExecutionPolicy::slot_class`. -/
def WorkflowPolicy.slotClass : WorkflowPolicy → Option SlotClass
  | .localOnly => none
  | .foregroundConcurrent _ _ => some .foregroundConcurrent
  | .foregroundExclusive _ => some .foregroundExclusive
  | .preemptAll => some .logout

/-- The rule that keeps a workflow waiting, or `none` when it may go on.
`sendsRequest` says whether it has a request ready. Mirrors `admit_workflow`. -/
def workflowRefusal (cap lease : Nat) (ctx : SlotContext) (policy : WorkflowPolicy)
    (org : Option Nat) (sendsRequest : Bool) : Option SlotRefusal :=
  match policy.slotClass with
  | none => none
  | some .foregroundConcurrent =>
    if sendsRequest then
      slotRefusal cap lease ctx ⟨.foregroundConcurrent, org⟩ policy.requiresSession
    else none
  | some cls => slotRefusal cap lease ctx ⟨cls, org⟩ policy.requiresSession

/-- A local workflow runs whatever is in flight, held back, or being renewed. -/
theorem local_only_ignores_slots
    (cap lease : Nat) (ctx : SlotContext) (org : Option Nat) (sendsRequest : Bool) :
    workflowRefusal cap lease ctx .localOnly org sendsRequest = none := rfl

/-- So does a sign-out, with or without a request, and nothing else stays
active beside it. -/
theorem preempt_all_ignores_slots
    (cap lease : Nat) (ctx : SlotContext) (org : Option Nat) (sendsRequest : Bool) :
    workflowRefusal cap lease ctx .preemptAll org sendsRequest = none ∧
    startSlot ctx.active ⟨.logout, org⟩ = [⟨.logout, org⟩] := by
  simp [workflowRefusal, WorkflowPolicy.slotClass, slotRefusal, startSlot]

/-- A read that answers itself from local state needs no slot. -/
theorem local_answer_needs_no_slot
    (cap lease : Nat) (ctx : SlotContext) (requiresSession storesRows : Bool)
    (org : Option Nat) :
    workflowRefusal cap lease ctx (.foregroundConcurrent requiresSession storesRows)
      org false = none := rfl

/-- A read's request follows the slot rules, so what those rules promise about
reads holds for every concurrent workflow. -/
theorem read_request_follows_slot_rules
    (cap lease : Nat) (ctx : SlotContext) (requiresSession storesRows : Bool)
    (org : Option Nat) :
    workflowRefusal cap lease ctx (.foregroundConcurrent requiresSession storesRows)
      org true =
    slotRefusal cap lease ctx ⟨.foregroundConcurrent, org⟩ requiresSession := rfl

/-- A workflow that replays its requests goes on only while nothing else is in
flight, and that already holds before its first step. -/
theorem exclusive_workflow_runs_alone
    (cap lease : Nat) (ctx : SlotContext) (requiresSession : Bool)
    (org : Option Nat) (sendsRequest : Bool)
    (hAdmit : workflowRefusal cap lease ctx (.foregroundExclusive requiresSession)
      org sendsRequest = none) :
    ctx.active = [] := by
  simp only [workflowRefusal, WorkflowPolicy.slotClass, slotRefusal, SlotUse.isExclusive,
    reduceCtorEq, ite_false, ite_true] at hAdmit
  split at hAdmit
  · cases hAdmit
  split at hAdmit
  · cases hAdmit
  split at hAdmit
  · exact List.isEmpty_iff.mp (by assumption)
  · cases hAdmit

/-- A workflow that works before sign-in never waits for a session. -/
theorem signed_out_workflow_never_waits_for_session
    (cap lease : Nat) (ctx : SlotContext) (policy : WorkflowPolicy)
    (org : Option Nat) (sendsRequest : Bool)
    (hSignedOut : policy.requiresSession = false) :
    workflowRefusal cap lease ctx policy org sendsRequest ≠ some .session := by
  cases policy with
  | localOnly => simp [workflowRefusal, WorkflowPolicy.slotClass]
  | preemptAll => simp [WorkflowPolicy.requiresSession] at hSignedOut
  | foregroundConcurrent requiresSession storesRows =>
    simp only [WorkflowPolicy.requiresSession] at hSignedOut
    subst hSignedOut
    cases sendsRequest
    · simp [workflowRefusal, WorkflowPolicy.slotClass]
    · simp only [workflowRefusal, WorkflowPolicy.slotClass, WorkflowPolicy.requiresSession,
        slotRefusal, sessionAllows, SlotUse.isExclusive]
      repeat' split
      all_goals try simp_all
      rename_i hPool
      rw [← hPool.2]
      simp
  | foregroundExclusive requiresSession =>
    simp only [WorkflowPolicy.requiresSession] at hSignedOut
    subst hSignedOut
    simp only [workflowRefusal, WorkflowPolicy.slotClass, WorkflowPolicy.requiresSession,
      slotRefusal, sessionAllows, SlotUse.isExclusive]
    repeat' split
    all_goals simp_all

/-- info: 'Tearleads.Sync.local_only_ignores_slots' depends on axioms: [propext] -/
#guard_msgs in
#print axioms local_only_ignores_slots

/-- info: 'Tearleads.Sync.preempt_all_ignores_slots' depends on axioms: [propext] -/
#guard_msgs in
#print axioms preempt_all_ignores_slots

/-- info: 'Tearleads.Sync.local_answer_needs_no_slot' depends on axioms: [propext] -/
#guard_msgs in
#print axioms local_answer_needs_no_slot

/-- info: 'Tearleads.Sync.read_request_follows_slot_rules' depends on axioms: [propext] -/
#guard_msgs in
#print axioms read_request_follows_slot_rules

/-- info: 'Tearleads.Sync.exclusive_workflow_runs_alone' depends on axioms: [propext] -/
#guard_msgs in
#print axioms exclusive_workflow_runs_alone

/-- info: 'Tearleads.Sync.signed_out_workflow_never_waits_for_session' depends on axioms: [propext] -/
#guard_msgs in
#print axioms signed_out_workflow_never_waits_for_session

end Tearleads.Sync
