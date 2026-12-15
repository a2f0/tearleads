/-!
# Container path access algebra (Gate F4 of #2682)

Models container path access resolution from
`packages/core/crates/tearleads-core/src/keying/container/grants/path.rs`
(`resolve_container_path_user_access_level` and `container_path_access`) and
`packages/crypto/src/keying/containerAccess/containerPathAccess.ts`:
a root-to-leaf path's effective access for a user is the max-fold over the
direct grants reaching that user on every container along the path.
-/

namespace Tearleads.Access

/-- The ordered container access levels (`read < write < admin`). -/
inductive Level where
  | read
  | write
  | admin
  deriving DecidableEq, Repr

def Level.rank : Level → Nat
  | .read => 1
  | .write => 2
  | .admin => 3

def Level.name : Level → String
  | .read => "read"
  | .write => "write"
  | .admin => "admin"

def optionRank : Option Level → Nat
  | none => 0
  | some level => level.rank

/-- Higher of two access levels; matches `higher` in `grants/path.rs` and
`mergeContainerAccessLevel` in `containerPathAccess.ts`. -/
def maxLevel : Option Level → Option Level → Option Level
  | none, incoming => incoming
  | current, none => current
  | some current, some incoming =>
    if incoming.rank > current.rank then some incoming else some current

/-- One direct grant on a container, projected to whether it reaches the user
(either directly as a user grant or via membership in a referenced principal). -/
structure DirectGrant where
  reaches : Bool
  level : Level
  deriving DecidableEq, Repr

/-- Effective access a single container's own direct grants allow the user. -/
def containerAccess (grants : List DirectGrant) : Option Level :=
  grants.foldl
    (fun acc grant => if grant.reaches then maxLevel acc (some grant.level) else acc)
    none

/-- Effective access a root-to-leaf container path allows the user. -/
def resolvePathAccess (path : List (List DirectGrant)) : Option Level :=
  (path.map containerAccess).foldl maxLevel none

/-- Whether a path satisfies a minimum required access level. -/
def meetsMinimum (resolved : Option Level) (minimum : Level) : Bool :=
  decide (optionRank resolved ≥ minimum.rank)

theorem maxLevel_none_left (x : Option Level) : maxLevel none x = x := by
  cases x <;> rfl

theorem maxLevel_none_right (x : Option Level) : maxLevel x none = x := by
  cases x <;> rfl

theorem maxLevel_comm (x y : Option Level) : maxLevel x y = maxLevel y x := by
  cases x with
  | none => cases y <;> rfl
  | some a =>
    cases y with
    | none => rfl
    | some b => cases a <;> cases b <;> rfl

theorem maxLevel_assoc (x y z : Option Level) :
    maxLevel (maxLevel x y) z = maxLevel x (maxLevel y z) := by
  cases x with
  | none => simp [maxLevel_none_left]
  | some a =>
    cases y with
    | none => simp [maxLevel_none_left, maxLevel_none_right]
    | some b =>
      cases z with
      | none => simp [maxLevel_none_right]
      | some c => cases a <;> cases b <;> cases c <;> rfl

theorem maxLevel_idem (x : Option Level) : maxLevel x x = x := by
  cases x with
  | none => rfl
  | some a => cases a <;> rfl

theorem optionRank_maxLevel (x y : Option Level) :
    optionRank (maxLevel x y) = max (optionRank x) (optionRank y) := by
  cases x with
  | none => cases y <;> rfl
  | some a =>
    cases y with
    | none => cases a <;> rfl
    | some b => cases a <;> cases b <;> rfl

theorem foldl_maxLevel_init (init : Option Level) (xs : List (Option Level)) :
    xs.foldl maxLevel init = maxLevel init (xs.foldl maxLevel none) := by
  induction xs generalizing init with
  | nil => simp [maxLevel_none_right]
  | cons head tail ih =>
    simp only [List.foldl_cons, maxLevel_none_left]
    rw [ih (maxLevel init head), ih head, maxLevel_assoc]

/-- Gate F4: path access is additive along root-to-leaf path concatenation. -/
theorem resolvePathAccess_append (anc desc : List (List DirectGrant)) :
    resolvePathAccess (anc ++ desc) =
      maxLevel (resolvePathAccess anc) (resolvePathAccess desc) := by
  unfold resolvePathAccess
  rw [List.map_append, List.foldl_append, foldl_maxLevel_init]

private theorem containerAccess_fold_init (init : Option Level) (grants : List DirectGrant) :
    grants.foldl
        (fun acc g => if g.reaches then maxLevel acc (some g.level) else acc)
        init =
      maxLevel init (containerAccess grants) := by
  unfold containerAccess
  induction grants generalizing init with
  | nil => simp [maxLevel_none_right]
  | cons head tail ih =>
    simp only [List.foldl_cons]
    cases head.reaches with
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      exact ih init
    | true =>
      simp only [↓reduceIte, maxLevel_none_left]
      rw [ih (maxLevel init (some head.level)), ih (some head.level), maxLevel_assoc]

/-- Direct grants within one container combine additively via `maxLevel`. -/
theorem containerAccess_append (left right : List DirectGrant) :
    containerAccess (left ++ right) =
      maxLevel (containerAccess left) (containerAccess right) := by
  unfold containerAccess
  rw [List.foldl_append]
  exact containerAccess_fold_init _ right

/-- Gate F4: adding a grant to any container cannot lower its effective access. -/
theorem containerAccess_monotone_append (grants extra : List DirectGrant) :
    optionRank (containerAccess grants) ≤ optionRank (containerAccess (grants ++ extra)) := by
  rw [containerAccess_append, optionRank_maxLevel]
  exact Nat.le_max_left _ _

/-- Gate F4: adding grants to any container along a path is monotone. -/
theorem resolvePathAccess_monotone_grant
    (prefixPath : List (List DirectGrant))
    (target extra : List DirectGrant)
    (suffixPath : List (List DirectGrant)) :
    optionRank (resolvePathAccess (prefixPath ++ [target] ++ suffixPath)) ≤
      optionRank (resolvePathAccess (prefixPath ++ [target ++ extra] ++ suffixPath)) := by
  have hSingle :
      optionRank (resolvePathAccess [target]) ≤
        optionRank (resolvePathAccess [target ++ extra]) := by
    simp only [resolvePathAccess, List.map_cons, List.map_nil, List.foldl_cons, List.foldl_nil,
      maxLevel_none_left]
    exact containerAccess_monotone_append target extra
  rw [resolvePathAccess_append, resolvePathAccess_append, resolvePathAccess_append,
    resolvePathAccess_append, optionRank_maxLevel, optionRank_maxLevel, optionRank_maxLevel,
    optionRank_maxLevel]
  omega

/-- Gate F4 (`docs/security-guarantees.md`): revoking grants on an ancestor
prefix removes access on every path through it unless a descendant re-grants. -/
theorem ancestor_revoke_removes_access
    (anc desc : List (List DirectGrant))
    (hRevoked : resolvePathAccess anc = none) :
    resolvePathAccess (anc ++ desc) = resolvePathAccess desc := by
  rw [resolvePathAccess_append, hRevoked, maxLevel_none_left]

/-- Effective access a document inherits across its server-accepted linked
container paths (`recompute_documents_effective_access_for_server_ids` in
`packages/core/crates/tearleads-client/src/repos/container_access_docs.rs`). -/
def resolveDocumentAccess (linkedPaths : List (List (List DirectGrant))) : Option Level :=
  (linkedPaths.map resolvePathAccess).foldl maxLevel none

/-- One-step parent-to-child recurrence used by local container access
propagation (`container_access.rs`): a container's effective access equals
`max(parent effective access, container's own direct grants)`. -/
theorem resolvePathAccess_snoc
    (parentPath : List (List DirectGrant))
    (node : List DirectGrant) :
    resolvePathAccess (parentPath ++ [node]) =
      maxLevel (resolvePathAccess parentPath) (containerAccess node) := by
  rw [resolvePathAccess_append]
  simp [resolvePathAccess, maxLevel_none_left]

/-- A descendant container with no direct grants inherits its parent path's
exact effective access, so folding root-to-descendant propagates policy access
changes below the root without republishing descendant rows. -/
theorem resolvePathAccess_inherited_child
    (parentPath : List (List DirectGrant))
    (node : List DirectGrant)
    (hNoDirect : containerAccess node = none) :
    resolvePathAccess (parentPath ++ [node]) = resolvePathAccess parentPath := by
  rw [resolvePathAccess_snoc, hNoDirect, maxLevel_none_right]

/-- Document effective access is additive across linked container sets. -/
theorem resolveDocumentAccess_append
    (left right : List (List (List DirectGrant))) :
    resolveDocumentAccess (left ++ right) =
      maxLevel (resolveDocumentAccess left) (resolveDocumentAccess right) := by
  unfold resolveDocumentAccess
  rw [List.map_append, List.foldl_append, foldl_maxLevel_init]

/-- Adding grants to any container along any linked path cannot lower a
document's effective access. -/
theorem resolveDocumentAccess_monotone_grant
    (before after : List (List (List DirectGrant)))
    (prefixPath : List (List DirectGrant))
    (target extra : List DirectGrant)
    (suffixPath : List (List DirectGrant)) :
    optionRank
        (resolveDocumentAccess (before ++ [prefixPath ++ [target] ++ suffixPath] ++ after)) ≤
      optionRank
        (resolveDocumentAccess
          (before ++ [prefixPath ++ [target ++ extra] ++ suffixPath] ++ after)) := by
  have hPath := resolvePathAccess_monotone_grant prefixPath target extra suffixPath
  have hSingle :
      optionRank (resolveDocumentAccess [prefixPath ++ [target] ++ suffixPath]) ≤
        optionRank (resolveDocumentAccess [prefixPath ++ [target ++ extra] ++ suffixPath]) := by
    simp only [resolveDocumentAccess, List.map_cons, List.map_nil, List.foldl_cons,
      List.foldl_nil, maxLevel_none_left]
    exact hPath
  rw [resolveDocumentAccess_append, resolveDocumentAccess_append,
    resolveDocumentAccess_append, resolveDocumentAccess_append,
    optionRank_maxLevel, optionRank_maxLevel, optionRank_maxLevel, optionRank_maxLevel]
  omega

/-- Corollary: after an ancestor revoke, the path grants no access iff no
descendant re-grants. -/
theorem ancestor_revoke_no_access_iff
    (anc desc : List (List DirectGrant))
    (hRevoked : resolvePathAccess anc = none) :
    resolvePathAccess (anc ++ desc) = none ↔ resolvePathAccess desc = none := by
  rw [ancestor_revoke_removes_access anc desc hRevoked]

/-- info: 'Tearleads.Access.containerAccess_monotone_append' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms containerAccess_monotone_append

/-- info: 'Tearleads.Access.resolvePathAccess_append' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms resolvePathAccess_append

/-- info: 'Tearleads.Access.resolvePathAccess_snoc' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms resolvePathAccess_snoc

/-- info: 'Tearleads.Access.resolvePathAccess_inherited_child' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms resolvePathAccess_inherited_child

/-- info: 'Tearleads.Access.resolvePathAccess_monotone_grant' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms resolvePathAccess_monotone_grant

/-- info: 'Tearleads.Access.resolveDocumentAccess_append' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms resolveDocumentAccess_append

/-- info: 'Tearleads.Access.resolveDocumentAccess_monotone_grant' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms resolveDocumentAccess_monotone_grant

/-- info: 'Tearleads.Access.ancestor_revoke_removes_access' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms ancestor_revoke_removes_access

/-- info: 'Tearleads.Access.ancestor_revoke_no_access_iff' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms ancestor_revoke_no_access_iff

end Tearleads.Access
