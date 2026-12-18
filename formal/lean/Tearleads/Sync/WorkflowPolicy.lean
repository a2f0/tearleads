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

/-- Operations a foreground caller waits for (`foreground_workflow_id` is `some`). -/
def SlotUse.isForeground (u : SlotUse) : Bool :=
  match u.cls with
  | .foregroundConcurrent | .foregroundExclusive => true
  | _ => false

/-- Subtracting foreground workflow count (`active_foreground_workflow_ids`) from
total active HTTP count (`active_http_request_ids`) is positive iff at least one
non-foreground operation (background pass, session renewal, or sign-out) is in
flight. -/
theorem non_foreground_count_positive_iff (active : List SlotUse) :
    active.countP SlotUse.isForeground < active.length ↔
      active.any (fun u => !u.isForeground) = true := by
  induction active with
  | nil => simp
  | cons u us ih =>
    have hLe : us.countP SlotUse.isForeground ≤ us.length := List.countP_le_length
    cases hFg : u.isForeground
    · simp only [List.countP_cons, List.length_cons, List.any_cons, hFg, Bool.not_false,
        Bool.true_or, Bool.false_eq_true, ite_false, iff_true]
      omega
    · simp only [List.countP_cons, List.length_cons, List.any_cons, hFg, Bool.not_true,
        Bool.false_or, ite_true]
      constructor
      · intro hLt
        exact ih.mp (by omega)
      · intro hAny
        have := ih.mpr hAny
        omega

/-- Any in-flight background pass contributes to the non-foreground surplus over
`active_foreground_workflow_ids`. -/
theorem background_implies_non_foreground_count_positive
    (active : List SlotUse)
    (hBg : active.any SlotUse.isBackground = true) :
    active.countP SlotUse.isForeground < active.length := by
  rw [non_foreground_count_positive_iff, List.any_eq_true]
  obtain ⟨u, hMem, hUBg⟩ := List.any_eq_true.mp hBg
  refine ⟨u, hMem, ?_⟩
  cases hCls : u.cls <;> simp_all [SlotUse.isBackground, SlotUse.isForeground]

/-- When every active operation is a foreground workflow (for instance a
concurrent read such as `syncDataUsage`), the non-foreground surplus is zero and
no background pass is in flight. -/
theorem foreground_only_zero_non_foreground_count
    (active : List SlotUse)
    (hFg : ∀ u ∈ active, u.isForeground = true) :
    active.length - active.countP SlotUse.isForeground = 0 ∧
    active.any SlotUse.isBackground = false := by
  constructor
  · have hEq : active.countP SlotUse.isForeground = active.length :=
      List.countP_eq_length.mpr hFg
    omega
  · rw [List.any_eq_false]
    intro u hMem
    have hUFg := hFg u hMem
    cases hCls : u.cls <;> simp_all [SlotUse.isBackground, SlotUse.isForeground]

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

/-- info: 'Tearleads.Sync.non_foreground_count_positive_iff' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms non_foreground_count_positive_iff

/-- info: 'Tearleads.Sync.background_implies_non_foreground_count_positive' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms background_implies_non_foreground_count_positive

/-- info: 'Tearleads.Sync.foreground_only_zero_non_foreground_count' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms foreground_only_zero_non_foreground_count

end Tearleads.Sync
