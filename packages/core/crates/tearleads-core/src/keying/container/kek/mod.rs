//! Container key-encryption keys: which key a container is at, and who that
//! key is wrapped to.
//!
//! This is the verification side of `keying/containerKek` in
//! `@tearleads/crypto`:
//!
//! - [`verify_container_kek_state`] holds a key epoch and its wraps to the
//!   container's verified manifests.
//! - [`derive_container_kek_recipient_targets`] says who a container's key
//!   is wrapped to.
//! - [`ContainerKeyEpoch`], [`ContainerKekRecipientTarget`], and
//!   [`ContainerUserRecipientKey`] read the artifacts those are made of, and
//!   [`container_kek_public_commitment`] names a key epoch by its key.
//!
//! No key is unwrapped here and no secret crosses: a wrap is read and never
//! opened. What other verifiers accepted reaches these functions as evidence
//! `@tearleads/crypto` wrote (`containerKekEvidence.ts`), read as the
//! JavaScript values it held. One answer is not the core's yet and crosses
//! with that evidence: whether a verified principal policy holds the state a
//! container cites for a group.

mod epoch;
mod evidence;
mod lineage;
mod recipients;
mod user_key;
mod verify;
mod wraps;

#[cfg(test)]
mod tests;

pub use self::epoch::{
    CONTAINER_KEK_MATERIAL_ID_PREFIX, ContainerKeyEpoch, PublicKeySource,
    container_kek_public_commitment, container_key_epoch_hash, is_container_kek_material_id,
};
pub use self::recipients::{
    ContainerKekRecipientTarget, RecipientKeyEpochId, container_kek_recipient_target_hash,
    derive_container_kek_recipient_targets, derive_principal_recipient_key_epoch_id,
    targets_answer, targets_draft,
};
pub use self::user_key::ContainerUserRecipientKey;
pub use self::verify::{
    ContainerKekStateInput, VerifiedContainerKekState, verify_container_kek_state,
};
pub use self::wraps::ContainerKeyWrap;
use crate::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

/// `toVerificationResult`: a plain error as the `invalid_shape` refusal a
/// verifier that returns a result makes of it.
fn as_verification(refusal: KeyingRefusal) -> KeyingRefusal {
    match refusal.kind {
        KeyingRefusalKind::Error => {
            KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, refusal.message)
        }
        KeyingRefusalKind::Verification(_) | KeyingRefusalKind::PrincipalPolicyValidation(_) => {
            refusal
        }
    }
}
