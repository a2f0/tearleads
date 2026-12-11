//! Sans-I/O stateful client subsystem machines covering documents/Loro,
//! container hydration & connect-attempt waiting, and principal/org/session/
//! keyring lifecycles.

/// Container hydration, reconnect refresh, tree catch-up, and connect-attempt
/// wait state machines.
pub mod containers;
/// Local document search & calendar index maintenance state machine.
pub mod document_index;
mod document_index_coordinator;
/// Document attachment held-copy, owed listing read, and removed-slot detach
/// state machines.
pub mod documents;
/// Principal held-head, organization creation, deferred enrollment retry, and
/// device pairing initiator state machines.
pub mod identity;
/// Active install user-encryption-keys scope tracking state machine.
pub mod keyring;
/// Loro runtime health, window drain gate, orphan window judgement, and
/// single-update isolation state machines (`#3194`).
pub mod loro;

#[cfg(test)]
mod document_index_tests;
#[cfg(test)]
mod tests;

const POS_ZERO_BITS: u64 = 0.0_f64.to_bits();
const NEG_ZERO_BITS: u64 = (-0.0_f64).to_bits();

/// Exact ECMAScript `===` equality for IEEE-754 `f64` tokens (`-0.0 === +0.0`,
/// `NaN !== NaN`).
#[must_use]
pub(crate) fn same_js_number(left: f64, right: f64) -> bool {
    if left.is_nan() || right.is_nan() {
        return false;
    }
    let l = left.to_bits();
    let r = right.to_bits();
    l == r
        || ((l == POS_ZERO_BITS || l == NEG_ZERO_BITS)
            && (r == POS_ZERO_BITS || r == NEG_ZERO_BITS))
}
