//! Principal keying: principal states, principal policies and their history,
//! and organization authorizations. `PrincipalKeyingService` answers from
//! here.

use super::{Draft, JsValue, KeyingResult, domain_hash, refuse_error};
use crate::canonical::KeyingHashDomain;

/// The fields of a signed principal state its history index leaf covers, in
/// the order the TypeScript writes them.
const LEAF_FIELDS: [&str; 7] = [
    "principalType",
    "principalId",
    "version",
    "keyEpoch",
    "keyFingerprint",
    "stateHash",
    "signature",
];

/// `principalHistoryIndexLeaf`: the leaf a signed principal state is in its
/// principal's history index.
///
/// The leaf is a hash of what the state holds and judges none of it, as the
/// TypeScript does not: the state is verified where it is appended.
///
/// # Errors
///
/// The serializer's refusal of the first leaf field that canonical JSON
/// cannot hold, such as one the state does not have.
pub fn history_index_leaf(state: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let Some(state) = state.as_record() else {
        return refuse_error("principal history leaf needs a principal state");
    };
    domain_hash(
        KeyingHashDomain::PrincipalHistoryLeaf,
        Draft::object(LEAF_FIELDS.map(|field| (field, state.get(field).into()))),
    )
}

#[cfg(test)]
mod tests;
