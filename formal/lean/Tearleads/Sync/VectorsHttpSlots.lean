import Tearleads.Sync.WorkflowPolicy
import Tearleads.Sync.VectorsAdoption

/-!
# HTTP slot admission vector export

Generates `formal/lean/vectors/sync_http_slots.json`, replayed directly against
`tearleads-client`'s `sync::http_slots` under `cargo test`. Every candidate
class is tried against every set of active operations, session standing, and
drain lease listed here, with the production pool size and lease length, and so
is every workflow policy, with and without a request ready.
-/

namespace Tearleads.Sync.Vectors.HttpSlots

open Tearleads.Sync Tearleads.Sync.Vectors

/-- `MAX_FOREGROUND_CONCURRENT_HTTP`. -/
def poolSize : Nat := 4

/-- `EXCLUSIVE_DRAIN_LEASE_MS`. -/
def leaseMs : Nat := 2000

private def now : Nat := 10000

private def classJson : SlotClass → String
  | .background .intentReplay => "\"background_intent_replay\""
  | .background .discovery => "\"background_discovery\""
  | .background .other => "\"background_other\""
  | .foregroundConcurrent => "\"foreground_concurrent\""
  | .foregroundExclusive => "\"foreground_exclusive\""
  | .sessionRenewal => "\"session_renewal\""
  | .logout => "\"logout\""

private def gateJson : SessionGate → String
  | .usable => "\"usable\""
  | .renewalPending => "\"renewal_pending\""
  | .signInRequired => "\"sign_in_required\""

/-- Refusals carry their Rust variant names. -/
private def refusalJson : Option SlotRefusal → String
  | none => "null"
  | some .session => "\"Session\""
  | some .exclusiveInFlight => "\"ExclusiveInFlight\""
  | some .workInFlight => "\"WorkInFlight\""
  | some .draining => "\"Draining\""
  | some .backgroundBusy => "\"BackgroundBusy\""
  | some .foregroundPoolFull => "\"ForegroundPoolFull\""
  | some .readModelBusy => "\"ReadModelBusy\""

private def useJson (u : SlotUse) : String :=
  s!"\{\"class\":{classJson u.cls},\"org\":{jsonOptNat u.org}}"

private def lane : SlotUse := ⟨.background .other, none⟩
private def replay : SlotUse := ⟨.background .intentReplay, none⟩
private def crawl : SlotUse := ⟨.background .discovery, none⟩
private def read : SlotUse := ⟨.foregroundConcurrent, none⟩
private def exclusive : SlotUse := ⟨.foregroundExclusive, none⟩
private def renewal : SlotUse := ⟨.sessionRenewal, none⟩
private def logout : SlotUse := ⟨.logout, none⟩

private def activeSets : List (List SlotUse) := [
  [], [lane], [replay], [crawl], [replay, crawl], [read],
  [read, read, read], [read, read, read, read], [lane, read, read, read, read],
  [⟨.background .other, some 1⟩], [⟨.foregroundConcurrent, some 1⟩],
  [exclusive], [renewal], [logout]
]

private def candidates : List (SlotUse × Bool) := [
  (lane, true), (replay, true), (crawl, true), (⟨.background .other, some 1⟩, true),
  (read, true), (read, false), (⟨.foregroundConcurrent, some 1⟩, true), (⟨.foregroundConcurrent, some 2⟩, true),
  (exclusive, true), (exclusive, false), (renewal, true), (logout, true)
]

/-- No lease, one that still holds, one at its deadline, and one whose deadline
is further away than a lease can be. -/
private def drains : List (Option Nat) :=
  [none, some (now + 1), some (now + leaseMs), some now, some (now + leaseMs + 1)]

private def contexts : List SlotContext :=
  activeSets.map (fun active => ⟨active, none, .usable, now⟩) ++
  [SessionGate.renewalPending, .signInRequired].flatMap (fun gate =>
    [[], [lane], [read], [renewal]].map (fun active => ⟨active, none, gate, now⟩)) ++
  drains.tail.flatMap (fun drain =>
    [[], [lane], [replay], [read]].map (fun active => ⟨active, drain, .usable, now⟩))

private def caseJson (ctx : SlotContext) (candidate : SlotUse × Bool) : String :=
  let (use, authenticated) := candidate
  let refusal := slotRefusal poolSize leaseMs ctx use authenticated
  let active := "[" ++ ",".intercalate (ctx.active.map useJson) ++ "]"
  s!"\{\"active\":{active},\"drainDeadline\":{jsonOptNat ctx.drain}," ++
  s!"\"session\":{gateJson ctx.gate},\"now\":{ctx.now},\"candidate\":{useJson use}," ++
  s!"\"authenticated\":{jsonBool authenticated},\"refusal\":{refusalJson refusal}," ++
  s!"\"drainAfter\":{jsonOptNat (drainAfter leaseMs ctx use refusal)}}"

private def policyJson : WorkflowPolicy → String
  | .localOnly => "\"local\""
  | .foregroundConcurrent _ _ => "\"concurrent\""
  | .foregroundExclusive _ => "\"exclusive\""
  | .preemptAll => "\"preempt\""

private def workflows : List (WorkflowPolicy × Option Nat) := [
  (.localOnly, none), (.preemptAll, none),
  (.foregroundConcurrent true true, none), (.foregroundConcurrent true true, some 1),
  (.foregroundConcurrent false false, none),
  (.foregroundExclusive true, none), (.foregroundExclusive false, none)
]

private def workflowJson (ctx : SlotContext) (workflow : WorkflowPolicy × Option Nat)
    (sendsRequest : Bool) : String :=
  let (policy, org) := workflow
  let refusal := workflowRefusal poolSize leaseMs ctx policy org sendsRequest
  let active := "[" ++ ",".intercalate (ctx.active.map useJson) ++ "]"
  s!"\{\"active\":{active},\"drainDeadline\":{jsonOptNat ctx.drain}," ++
  s!"\"session\":{gateJson ctx.gate},\"now\":{ctx.now},\"policy\":{policyJson policy}," ++
  s!"\"org\":{jsonOptNat org},\"requiresSession\":{jsonBool policy.requiresSession}," ++
  s!"\"sendsRequest\":{jsonBool sendsRequest},\"refusal\":{refusalJson refusal}}"

private def workflowCases (ctx : SlotContext) : List String :=
  workflows.flatMap (fun workflow => [false, true].map (workflowJson ctx workflow))

def fixture : String :=
  "{\n" ++
  "  \"$generated\": \"Generated by scripts/protocol/generateProtocolProofVectors.ts " ++
  "from formal/lean (lake exe sync-http-slot-vectors); do not edit.\",\n" ++
  s!"  \"lean\": \"{Lean.versionString}\",\n" ++
  s!"  \"poolSize\": {poolSize},\n" ++
  s!"  \"leaseMs\": {leaseMs},\n" ++
  s!"  \"admission\": {rowsJson (contexts.flatMap (fun ctx => candidates.map (caseJson ctx)))},\n" ++
  s!"  \"workflows\": {rowsJson (contexts.flatMap workflowCases)}\n" ++
  "}\n"

end Tearleads.Sync.Vectors.HttpSlots
