/-!
# Canonical UTF-16 scalar rank isomorphism

Models `utf16_rank` from
`packages/core/crates/tearleads-core/src/canonical/ordering.rs` and proves that
comparing two valid Unicode scalar values by `utf16Rank` is strictly equivalent
to lexicographic UTF-16 code-unit order (ECMAScript `<` on strings).
-/

namespace Tearleads.Canonical

/-- Exact mirror of `utf16_rank` in `tearleads-core/src/canonical/ordering.rs`.
Maps BMP scalars below `0xD800` to themselves, BMP scalars in `0xE000..=0xFFFF`
above supplementary scalars (`+ 0x100000`), and supplementary scalars
(`0x10000..=0x10FFFF`) into the surrogate band `0xD800..=0x10D7FF`. -/
def utf16Rank (scalar : Nat) : Nat :=
  if scalar < 0xD800 then
    scalar
  else if scalar < 0x10000 then
    scalar + 0x100000
  else
    scalar - 0x10000 + 0xD800

/-- Valid Unicode scalar value: below `0x110000` and outside the UTF-16
surrogate range `0xD800..=0xDFFF`. -/
def isValidScalar (scalar : Nat) : Prop :=
  scalar < 0xD800 ∨ (0xE000 ≤ scalar ∧ scalar < 0x110000)

/-- UTF-16 code-unit encoding of a Unicode scalar value: one 16-bit code unit
for BMP scalars, or a high/low surrogate pair for supplementary scalars. -/
def utf16CodeUnits (scalar : Nat) : List Nat :=
  if scalar < 0x10000 then
    [scalar]
  else
    let offset := scalar - 0x10000
    [0xD800 + offset / 0x400, 0xDC00 + offset % 0x400]

/-- Strict lexicographic order on lists of natural numbers. -/
def lexLt : List Nat → List Nat → Prop
  | [], [] => False
  | [], _ :: _ => True
  | _ :: _, [] => False
  | x :: xs, y :: ys => x < y ∨ (x = y ∧ lexLt xs ys)

/-- Executable UTF-16 code-unit ordering for two Unicode scalar values. -/
def compareScalarUtf16 (a b : Nat) : Ordering :=
  compare (utf16Rank a) (utf16Rank b)

/-- `utf16Rank` is strictly injective over all valid Unicode scalar values. -/
theorem utf16Rank_injective {a b : Nat}
    (ha : isValidScalar a) (hb : isValidScalar b)
    (heq : utf16Rank a = utf16Rank b) : a = b := by
  unfold utf16Rank at heq
  unfold isValidScalar at ha hb
  if haLow : a < 0xD800 then
    if hbLow : b < 0xD800 then
      simp only [haLow, hbLow, ↓reduceIte] at heq; omega
    else if hbBmp : b < 0x10000 then
      simp only [haLow, hbLow, hbBmp, ↓reduceIte] at heq; omega
    else
      simp only [haLow, hbLow, hbBmp, ↓reduceIte] at heq; omega
  else if haBmp : a < 0x10000 then
    if hbLow : b < 0xD800 then
      simp only [haLow, haBmp, hbLow, ↓reduceIte] at heq; omega
    else if hbBmp : b < 0x10000 then
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte] at heq; omega
    else
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte] at heq; omega
  else
    if hbLow : b < 0xD800 then
      simp only [haLow, haBmp, hbLow, ↓reduceIte] at heq; omega
    else if hbBmp : b < 0x10000 then
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte] at heq; omega
    else
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte] at heq; omega

/-- Exact isomorphism: `utf16Rank` strict inequality coincides with
lexicographic UTF-16 code-unit order across all valid Unicode scalar values. -/
theorem utf16Rank_lt_iff_utf16CodeUnits_lexLt {a b : Nat}
    (ha : isValidScalar a) (hb : isValidScalar b) :
    utf16Rank a < utf16Rank b ↔ lexLt (utf16CodeUnits a) (utf16CodeUnits b) := by
  unfold utf16Rank utf16CodeUnits isValidScalar at *
  if haLow : a < 0xD800 then
    have haBmp : a < 0x10000 := by omega
    if hbLow : b < 0xD800 then
      have hbBmp : b < 0x10000 := by omega
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
    else if hbBmp : b < 0x10000 then
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
      omega
    else
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_true]
      omega
  else if haBmp : a < 0x10000 then
    if hbLow : b < 0xD800 then
      have hbBmp : b < 0x10000 := by omega
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
      omega
    else if hbBmp : b < 0x10000 then
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
      omega
    else
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_true]
      omega
  else
    if hbLow : b < 0xD800 then
      have hbBmp : b < 0x10000 := by omega
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
      omega
    else if hbBmp : b < 0x10000 then
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
      omega
    else
      simp only [haLow, haBmp, hbLow, hbBmp, ↓reduceIte, lexLt, and_false, or_false]
      omega

/-- Transitivity of the canonical UTF-16 scalar order. -/
theorem utf16Rank_lt_trans {a b c : Nat}
    (hab : utf16Rank a < utf16Rank b) (hbc : utf16Rank b < utf16Rank c) :
    utf16Rank a < utf16Rank c :=
  Nat.lt_trans hab hbc

/-- Antisymmetry of the canonical UTF-16 scalar order. -/
theorem utf16Rank_lt_asymm {a b : Nat}
    (hab : utf16Rank a < utf16Rank b) : ¬ (utf16Rank b < utf16Rank a) :=
  Nat.not_lt_of_gt hab

/-- info: 'Tearleads.Canonical.utf16Rank_injective' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms utf16Rank_injective

/-- info: 'Tearleads.Canonical.utf16Rank_lt_iff_utf16CodeUnits_lexLt' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms utf16Rank_lt_iff_utf16CodeUnits_lexLt

/-- info: 'Tearleads.Canonical.utf16Rank_lt_trans' does not depend on any axioms -/
#guard_msgs in
#print axioms utf16Rank_lt_trans

/-- info: 'Tearleads.Canonical.utf16Rank_lt_asymm' does not depend on any axioms -/
#guard_msgs in
#print axioms utf16Rank_lt_asymm

end Tearleads.Canonical
