/-!
# HTTP slot admission and the exclusive drain lease

Models the pure admission rules in
`packages/core/crates/tearleads-client/src/sync/http_slots.rs`: which sync HTTP
operations may be in flight together, and the lease that holds new work back
for an exclusive workflow that found work in flight.

The theorems hold for any foreground pool size, lease length, list of active
operations, organizations, session standing, and clock reading.
`formal/tla/document-sync/SyncHttpSlotConcurrency.tla` checks the liveness side
on a bounded instance.
-/

namespace Tearleads.Sync

/-- Background passes, told apart by what may overlap. -/
inductive BackgroundPass where
  | intentReplay
  | discovery
  | other
  deriving DecidableEq, Repr

/-- Concurrency class of one HTTP operation. Mirrors `HttpSlotClass`. -/
inductive SlotClass where
  | background (pass : BackgroundPass)
  | foregroundConcurrent
  | foregroundExclusive
  | sessionRenewal
  | logout
  deriving DecidableEq, Repr

/-- One operation as admission sees it. Mirrors `HttpSlotUse`. -/
structure SlotUse where
  cls : SlotClass
  org : Option Nat
  deriving DecidableEq, Repr

/-- Whether the installed session can carry requests. Mirrors `SessionGate`. -/
inductive SessionGate where
  | usable
  | renewalPending
  | signInRequired
  deriving DecidableEq, Repr

/-- Why an operation may not start. Mirrors `HttpSlotRefusal`. -/
inductive SlotRefusal where
  | session
  | exclusiveInFlight
  | workInFlight
  | draining
  | backgroundBusy
  | foregroundPoolFull
  | readModelBusy
  deriving DecidableEq, Repr

/-- Everything besides the candidate that decides admission. `drain` is the
deadline of the drain lease, if one is held. -/
structure SlotContext where
  active : List SlotUse
  drain : Option Nat
  gate : SessionGate
  now : Nat

def SlotUse.isBackground (u : SlotUse) : Bool :=
  match u.cls with
  | .background _ => true
  | _ => false

def SlotUse.isRead (u : SlotUse) : Bool :=
  u.cls == .foregroundConcurrent

/-- Operations that run alone. -/
def SlotUse.isExclusive (u : SlotUse) : Bool :=
  match u.cls with
  | .foregroundExclusive | .sessionRenewal | .logout => true
  | _ => false

def SlotUse.isPass (pass : BackgroundPass) (u : SlotUse) : Bool :=
  u.cls == .background pass

/-- Whether an active operation reconciles the candidate's organization. -/
def readModelBusy (active : List SlotUse) (org : Option Nat) : Bool :=
  org.isSome && active.any (fun u => u.org == org)

/-- Mirrors `HttpSlotOccupancy::admits_background`. -/
def admitsBackground (active : List SlotUse) (pass : BackgroundPass) : Bool :=
  !active.any SlotUse.isBackground ||
  (pass == .discovery &&
    active.countP (SlotUse.isPass .intentReplay) == 1 &&
    active.countP (SlotUse.isPass .discovery) == 0 &&
    active.countP (SlotUse.isPass .other) == 0)

/-- Whether the lease holds new work back. Mirrors `ExclusiveDrainState::holds`. -/
def drainHolds (lease : Nat) (drain : Option Nat) (now : Nat) : Bool :=
  match drain with
  | none => false
  | some deadline => now < deadline && deadline - now ≤ lease

/-- Whether the session lets an operation of class `cls` start. -/
def sessionAllows (gate : SessionGate) (cls : SlotClass) (authenticated : Bool) : Bool :=
  match cls with
  | .logout => true
  | .background _ => gate == .usable
  | .sessionRenewal => gate == .renewalPending
  | .foregroundConcurrent | .foregroundExclusive =>
    !authenticated || gate != .renewalPending

/-- The rule that refuses `use`, or `none` when it may start. Mirrors
`admit_http_slot`. -/
def slotRefusal (cap lease : Nat) (ctx : SlotContext) (use : SlotUse)
    (authenticated : Bool) : Option SlotRefusal :=
  if use.cls = .logout then none
  else if sessionAllows ctx.gate use.cls authenticated = false then some .session
  else if ctx.active.any SlotUse.isExclusive then some .exclusiveInFlight
  else if use.isExclusive then
    if ctx.active.isEmpty then none else some .workInFlight
  else if drainHolds lease ctx.drain ctx.now then some .draining
  else
    let poolRefusal : Option SlotRefusal :=
      match use.cls with
      | .background pass =>
        if admitsBackground ctx.active pass then none else some .backgroundBusy
      | _ =>
        if ctx.active.countP SlotUse.isRead < cap then none else some .foregroundPoolFull
    match poolRefusal with
    | some refusal => some refusal
    | none => if readModelBusy ctx.active use.org then some .readModelBusy else none

/-- Drain deadline after `use` got `refusal`. Mirrors `drain_after_request`. -/
def drainAfter (lease : Nat) (ctx : SlotContext) (use : SlotUse)
    (refusal : Option SlotRefusal) : Option Nat :=
  match use.cls, refusal with
  | .logout, _ => none
  | .foregroundExclusive, none => none
  | .foregroundExclusive, some .workInFlight => some (ctx.now + lease)
  | _, _ => if drainHolds lease ctx.drain ctx.now then ctx.drain else none

/-- Operations in flight once `use` starts. Signing out cancels the rest. -/
def startSlot (active : List SlotUse) (use : SlotUse) : List SlotUse :=
  if use.cls = .logout then [use] else use :: active

/-- What every reachable set of active operations satisfies. -/
structure SlotInvariant (cap : Nat) (active : List SlotUse) : Prop where
  pool : active.countP SlotUse.isRead ≤ cap
  background :
    active.countP SlotUse.isBackground ≤ 1 ∨
    (active.countP SlotUse.isBackground = 2 ∧
      active.countP (SlotUse.isPass .intentReplay) = 1 ∧
      active.countP (SlotUse.isPass .discovery) = 1)
  alone : active.any SlotUse.isExclusive = true → active.length = 1
  readModels : active.Pairwise (fun a b => a.org = none ∨ a.org ≠ b.org)

theorem slotInvariant_nil (cap : Nat) : SlotInvariant cap [] :=
  ⟨by simp, by simp, by simp, by simp⟩

/-- Each background operation is exactly one kind of pass. -/
private theorem countP_background_split (active : List SlotUse) :
    active.countP SlotUse.isBackground =
      active.countP (SlotUse.isPass .intentReplay) +
      active.countP (SlotUse.isPass .discovery) +
      active.countP (SlotUse.isPass .other) := by
  induction active with
  | nil => rfl
  | cons u rest ih =>
    obtain ⟨cls, org⟩ := u
    cases cls with
    | background pass =>
      cases pass <;> simp [List.countP_cons, ih, SlotUse.isBackground, SlotUse.isPass] <;> omega
    | _ => simp [ih, SlotUse.isBackground, SlotUse.isPass]

private theorem singleton_invariant (cap : Nat) (use : SlotUse)
    (hRead : use.isRead = false) : SlotInvariant cap [use] := by
  refine ⟨by simp [hRead], Or.inl ?_, by simp, by simp⟩
  simp only [List.countP_cons, List.countP_nil]
  split <;> omega

private theorem readModel_free (active : List SlotUse) (org : Option Nat)
    (h : readModelBusy active org = false) :
    ∀ u ∈ active, org = none ∨ org ≠ u.org := by
  intro u hu
  cases org with
  | none => exact Or.inl rfl
  | some o =>
    right
    intro hEq
    have hAny : active.any (fun v => v.org == some o) = true :=
      List.any_eq_true.mpr ⟨u, hu, by simp [← hEq]⟩
    simp [readModelBusy, hAny] at h

/-- Starting any admitted operation keeps the pool bound, the background
overlap rule, sole occupancy, and one read-model pass per organization. -/
theorem admit_preserves_slot_invariants
    (cap lease : Nat) (ctx : SlotContext) (use : SlotUse) (authenticated : Bool)
    (hInv : SlotInvariant cap ctx.active)
    (hAdmit : slotRefusal cap lease ctx use authenticated = none) :
    SlotInvariant cap (startSlot ctx.active use) := by
  obtain ⟨cls, org⟩ := use
  by_cases hLogout : cls = .logout
  · subst hLogout
    exact singleton_invariant cap _ rfl
  simp only [slotRefusal, hLogout, ite_false] at hAdmit
  split at hAdmit
  · cases hAdmit
  split at hAdmit
  · cases hAdmit
  rename_i hNoExclusive
  split at hAdmit
  · rename_i hExclusive
    split at hAdmit
    · rename_i hEmpty
      have hNil : ctx.active = [] := List.isEmpty_iff.mp hEmpty
      simp only [startSlot, hLogout, ite_false, hNil]
      apply singleton_invariant
      cases cls <;> simp_all [SlotUse.isExclusive, SlotUse.isRead]
    · cases hAdmit
  rename_i hShared
  split at hAdmit
  · cases hAdmit
  simp only [startSlot, hLogout, ite_false]
  have hAlone : (⟨cls, org⟩ :: ctx.active).any SlotUse.isExclusive = false := by
    simp only [List.any_cons, Bool.or_eq_false_iff]
    exact ⟨by simpa using hShared, by simpa using hNoExclusive⟩
  cases cls with
  | background pass =>
    simp only at hAdmit
    by_cases hFits : admitsBackground ctx.active pass = true
    · simp only [hFits, ite_true] at hAdmit
      have hFree : readModelBusy ctx.active org = false := by
        cases h : readModelBusy ctx.active org <;> simp_all
      refine ⟨?_, ?_, by simp [hAlone], List.Pairwise.cons (readModel_free _ _ hFree) hInv.readModels⟩
      · simpa [List.countP_cons, SlotUse.isRead] using hInv.pool
      · simp only [admitsBackground, Bool.or_eq_true, Bool.not_eq_true',
          Bool.and_eq_true, beq_iff_eq] at hFits
        rcases hFits with hNone | ⟨⟨⟨hPass, hReplay⟩, hCrawl⟩, hOther⟩
        · left
          have hZero : ctx.active.countP SlotUse.isBackground = 0 := by
            rw [List.countP_eq_zero]
            intro u hu
            have := List.any_eq_false.mp hNone u hu
            simpa using this
          simp [List.countP_cons, hZero, SlotUse.isBackground]
        · right
          subst hPass
          have hSplit := countP_background_split ctx.active
          rw [List.countP_cons_of_pos (p := SlotUse.isBackground) rfl,
            List.countP_cons_of_neg (p := SlotUse.isPass .intentReplay) (by simp [SlotUse.isPass]),
            List.countP_cons_of_pos (p := SlotUse.isPass .discovery) rfl]
          omega
    · simp [hFits] at hAdmit
  | foregroundConcurrent =>
    simp only at hAdmit
    by_cases hRoom : ctx.active.countP SlotUse.isRead < cap
    · simp only [hRoom, ite_true] at hAdmit
      have hFree : readModelBusy ctx.active org = false := by
        cases h : readModelBusy ctx.active org <;> simp_all
      refine ⟨?_, ?_, by simp [hAlone], List.Pairwise.cons (readModel_free _ _ hFree) hInv.readModels⟩
      · rw [List.countP_cons_of_pos (p := SlotUse.isRead) rfl]
        omega
      · simpa [List.countP_cons, SlotUse.isBackground, SlotUse.isPass] using hInv.background
    · simp [hRoom] at hAdmit
  | foregroundExclusive => simp [SlotUse.isExclusive] at hShared
  | sessionRenewal => simp [SlotUse.isExclusive] at hShared
  | logout => exact absurd rfl hLogout

/-- An operation that settles leaves the rest within the same bounds. -/
theorem settle_preserves_slot_invariants
    (cap : Nat) (active remaining : List SlotUse)
    (hInv : SlotInvariant cap active)
    (hRest : remaining.Sublist active) :
    SlotInvariant cap remaining := by
  have hLe := fun p : SlotUse → Bool => hRest.countP_le (p := p)
  refine ⟨Nat.le_trans (hLe _) hInv.pool, ?_, ?_, hInv.readModels.sublist hRest⟩
  · have hAll := hLe SlotUse.isBackground
    have hReplay := hLe (SlotUse.isPass .intentReplay)
    have hCrawl := hLe (SlotUse.isPass .discovery)
    have hOther := hLe (SlotUse.isPass .other)
    have hSplit := countP_background_split active
    have hSplitRest := countP_background_split remaining
    rcases hInv.background with hOne | ⟨hTwo, hR, hC⟩ <;> omega
  · intro hAny
    obtain ⟨u, hMem, hAlone⟩ := List.any_eq_true.mp hAny
    have hLen := hInv.alone (List.any_eq_true.mpr ⟨u, hRest.subset hMem, hAlone⟩)
    have hPos := List.length_pos_of_mem hMem
    have hBound := hRest.length_le
    omega

/-- Background work never refuses a foreground read: with a session that can
carry it, nothing running alone, no drain, room in the pool, and no pass over
the same organization, a read starts whatever background passes are active. -/
theorem foreground_concurrent_independent_of_background
    (cap lease : Nat) (ctx : SlotContext) (org : Option Nat) (authenticated : Bool)
    (hSession : ctx.gate ≠ .renewalPending)
    (hAlone : ctx.active.any SlotUse.isExclusive = false)
    (hDrain : drainHolds lease ctx.drain ctx.now = false)
    (hRoom : ctx.active.countP SlotUse.isRead < cap)
    (hFree : readModelBusy ctx.active org = false) :
    slotRefusal cap lease ctx ⟨.foregroundConcurrent, org⟩ authenticated = none := by
  simp [slotRefusal, sessionAllows, SlotUse.isExclusive, hSession, hAlone, hDrain, hRoom, hFree]

/-- While a drain lease holds, no background pass starts. -/
theorem background_blocked_while_exclusive_draining
    (cap lease : Nat) (ctx : SlotContext) (pass : BackgroundPass) (org : Option Nat)
    (authenticated : Bool)
    (hDrain : drainHolds lease ctx.drain ctx.now = true) :
    slotRefusal cap lease ctx ⟨.background pass, org⟩ authenticated ≠ none := by
  simp only [slotRefusal, hDrain, SlotUse.isExclusive, ite_true]
  split
  · simp_all
  split
  · simp
  split
  · simp
  · simp

/-- A lease never holds work back for longer than one lease length, whatever
deadline it carries, and stops at its deadline. With the lease gone, a
background pass starts on an idle driver. -/
theorem exclusive_drain_deadline_bounded_and_expires
    (cap lease deadline : Nat) (ctx : SlotContext) (pass : BackgroundPass)
    (org : Option Nat) (authenticated : Bool)
    (hDrain : ctx.drain = some deadline) :
    (drainHolds lease ctx.drain ctx.now = true →
      ctx.now < deadline ∧ deadline ≤ ctx.now + lease) ∧
    (deadline ≤ ctx.now → drainHolds lease ctx.drain ctx.now = false) ∧
    (deadline ≤ ctx.now → ctx.gate = .usable → ctx.active = [] →
      slotRefusal cap lease ctx ⟨.background pass, org⟩ authenticated = none) := by
  have hExpired : deadline ≤ ctx.now → drainHolds lease ctx.drain ctx.now = false := by
    intro hLe
    have : ¬ ctx.now < deadline := by omega
    simp [drainHolds, hDrain, this]
  refine ⟨?_, hExpired, ?_⟩
  · intro hHolds
    simp [drainHolds, hDrain] at hHolds
    omega
  · intro hLe hUsable hIdle
    simp [slotRefusal, sessionAllows, SlotUse.isExclusive, hExpired hLe, hUsable, hIdle,
      admitsBackground, readModelBusy]

/-- Every refusal by work in flight renews the lease for exactly one lease
length from the time of that refusal, so a caller that keeps asking keeps it. -/
theorem refused_exclusive_renews_lease
    (cap lease : Nat) (ctx : SlotContext) (authenticated : Bool)
    (hLease : 0 < lease)
    (hRefused : slotRefusal cap lease ctx ⟨.foregroundExclusive, none⟩ authenticated =
      some .workInFlight) :
    drainAfter lease ctx ⟨.foregroundExclusive, none⟩
      (slotRefusal cap lease ctx ⟨.foregroundExclusive, none⟩ authenticated) =
        some (ctx.now + lease) ∧
    drainHolds lease (some (ctx.now + lease)) ctx.now = true := by
  constructor
  · rw [hRefused]; rfl
  · simp [drainHolds, hLease]

/-- Once the work in flight has drained, the exclusive workflow starts even
though its own lease still holds, and starting ends the lease. -/
theorem exclusive_starts_once_drained
    (cap lease : Nat) (ctx : SlotContext) (authenticated : Bool)
    (hSession : ctx.gate ≠ .renewalPending)
    (hIdle : ctx.active = []) :
    slotRefusal cap lease ctx ⟨.foregroundExclusive, none⟩ authenticated = none ∧
    drainAfter lease ctx ⟨.foregroundExclusive, none⟩ none = none := by
  simp [slotRefusal, sessionAllows, SlotUse.isExclusive, drainAfter, hSession, hIdle]

/-- While the session waits for its renewal, no authenticated operation starts
but the renewal itself and a sign-out. -/
theorem renewal_holds_authenticated_work
    (cap lease : Nat) (ctx : SlotContext) (use : SlotUse)
    (hGate : ctx.gate = .renewalPending)
    (hNotRenewal : use.cls ≠ .sessionRenewal) (hNotLogout : use.cls ≠ .logout) :
    slotRefusal cap lease ctx use true = some .session := by
  obtain ⟨cls, org⟩ := use
  cases cls <;> simp_all [slotRefusal, sessionAllows]

/-- Signing out always starts, whatever is in flight and whatever the session's
standing, and leaves only itself active with no lease held. -/
theorem logout_overrides_renewal_and_slots
    (cap lease : Nat) (ctx : SlotContext) (org : Option Nat) (authenticated : Bool) :
    slotRefusal cap lease ctx ⟨.logout, org⟩ authenticated = none ∧
    startSlot ctx.active ⟨.logout, org⟩ = [⟨.logout, org⟩] ∧
    drainAfter lease ctx ⟨.logout, org⟩ none = none := by
  simp [slotRefusal, startSlot, drainAfter]

/-- info: 'Tearleads.Sync.slotInvariant_nil' depends on axioms: [propext] -/
#guard_msgs in
#print axioms slotInvariant_nil

/-- info: 'Tearleads.Sync.admit_preserves_slot_invariants' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms admit_preserves_slot_invariants

/-- info: 'Tearleads.Sync.settle_preserves_slot_invariants' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms settle_preserves_slot_invariants

/-- info: 'Tearleads.Sync.foreground_concurrent_independent_of_background' depends on axioms: [propext] -/
#guard_msgs in
#print axioms foreground_concurrent_independent_of_background

/-- info: 'Tearleads.Sync.background_blocked_while_exclusive_draining' depends on axioms: [propext] -/
#guard_msgs in
#print axioms background_blocked_while_exclusive_draining

/-- info: 'Tearleads.Sync.exclusive_drain_deadline_bounded_and_expires' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms exclusive_drain_deadline_bounded_and_expires

/-- info: 'Tearleads.Sync.refused_exclusive_renews_lease' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms refused_exclusive_renews_lease

/-- info: 'Tearleads.Sync.exclusive_starts_once_drained' depends on axioms: [propext] -/
#guard_msgs in
#print axioms exclusive_starts_once_drained

/-- info: 'Tearleads.Sync.renewal_holds_authenticated_work' depends on axioms: [propext] -/
#guard_msgs in
#print axioms renewal_holds_authenticated_work

/-- info: 'Tearleads.Sync.logout_overrides_renewal_and_slots' depends on axioms: [propext] -/
#guard_msgs in
#print axioms logout_overrides_renewal_and_slots

end Tearleads.Sync
