//! Identity state heads and checkpoints: the identity half of
//! `checkpoints.ts` of `@tearleads/crypto`.

use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_nullable_hash_string, read_positive_integer,
    read_string,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

const HEAD: &str = "identity state head";
const CHECKPOINT: &str = "identity state checkpoint";

/// The head of an identity's state chain.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IdentityStateHead<'t> {
    /// The identity.
    pub identity_id: JsString<'t>,
    /// The state's version.
    pub version: f64,
    /// The state's hash.
    pub state_hash: &'t str,
    /// The state it follows, or `None` for an identity's first.
    pub previous_state_hash: Option<&'t str>,
}

impl<'t> IdentityStateHead<'t> {
    /// `normalizeIdentityStateHead`: the head `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a head requires, in
    /// the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &["identityId", "previousStateHash", "stateHash", "version"],
            HEAD,
        )?;
        Ok(Self {
            identity_id: read_string(record, "identityId", HEAD)?,
            version: read_positive_integer(record, "version", HEAD)?,
            state_hash: read_hash_string(record, "stateHash", HEAD)?,
            previous_state_hash: read_nullable_hash_string(record, "previousStateHash", HEAD)?,
        })
    }

    /// The head as the TypeScript returns it.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("identityId", self.identity_id.into()),
            ("version", self.version.into()),
            ("stateHash", self.state_hash.into()),
            ("previousStateHash", self.previous_state_hash.into()),
        ])
    }
}

/// The last state of an identity that a device accepted.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IdentityStateCheckpoint<'t> {
    /// The identity.
    pub identity_id: JsString<'t>,
    /// The state's version.
    pub version: f64,
    /// The state's hash.
    pub state_hash: &'t str,
}

impl<'t> IdentityStateCheckpoint<'t> {
    /// `normalizeIdentityStateCheckpoint`: the checkpoint `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a checkpoint requires.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(value, &["identityId", "stateHash", "version"], CHECKPOINT)?;
        Ok(Self {
            identity_id: read_string(record, "identityId", CHECKPOINT)?,
            version: read_positive_integer(record, "version", CHECKPOINT)?,
            state_hash: read_hash_string(record, "stateHash", CHECKPOINT)?,
        })
    }
}

/// The heads between a checkpoint and a head: every one normalized before
/// any is held to the chain, as the TypeScript maps them.
fn normalize_predecessors(predecessors: JsValue<'_>) -> KeyingResult<Vec<IdentityStateHead<'_>>> {
    if predecessors.is_null() || predecessors.is_undefined() {
        return Ok(Vec::new());
    }
    let Some(heads) = predecessors.as_array() else {
        return refuse_error("identity state checkpoint predecessors must be an array");
    };
    heads.iter().map(IdentityStateHead::normalize).collect()
}

/// What a head and its local checkpoint decide between them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum IdentityCheckpointStanding<'t> {
    /// The head is accepted: there is no checkpoint, or the head is it.
    Settled(IdentityStateHead<'t>),
    /// The head is ahead of the checkpoint, and is accepted only if the
    /// heads between them lead from one to the other.
    Ahead(IdentityStateHead<'t>, IdentityStateCheckpoint<'t>),
}

/// The first half of `verifyIdentityStateCheckpoint`: everything it decides
/// before it reads a predecessor.
///
/// # Errors
///
/// The refusal the TypeScript gives for a head or checkpoint that is not
/// one, a head of another identity, behind its checkpoint, or in conflict
/// with it.
pub fn identity_checkpoint_standing<'t>(
    head: JsValue<'t>,
    local_checkpoint: JsValue<'t>,
) -> KeyingResult<IdentityCheckpointStanding<'t>> {
    let head = IdentityStateHead::normalize(head)?;
    if !local_checkpoint.is_truthy() {
        return Ok(IdentityCheckpointStanding::Settled(head));
    }
    let checkpoint = IdentityStateCheckpoint::normalize(local_checkpoint)?;
    if head.identity_id != checkpoint.identity_id {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "identity state checkpoint does not match current identity",
        );
    }
    if head.version < checkpoint.version {
        return refuse(
            KeyingVerificationCode::Rollback,
            "identity state head is older than the local checkpoint",
        );
    }
    #[expect(
        clippy::float_cmp,
        reason = "versions are integers, compared as the TypeScript compares them"
    )]
    if head.version == checkpoint.version {
        if head.state_hash != checkpoint.state_hash {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "identity state head conflicts with the local checkpoint",
            );
        }
        return Ok(IdentityCheckpointStanding::Settled(head));
    }
    Ok(IdentityCheckpointStanding::Ahead(head, checkpoint))
}

/// `verifyIdentityStateCheckpoint`: the head `head` holds, held to the local
/// checkpoint. `local_checkpoint` is the checkpoint as its caller holds it: a
/// value that is not truthy is no checkpoint. `predecessors` is the array of
/// heads between the checkpoint and `head`, or nothing.
///
/// # Errors
///
/// As [`identity_checkpoint_standing`], and for predecessors that do not
/// lead from the checkpoint to the head.
pub fn verify_identity_state_checkpoint<'t>(
    head: JsValue<'t>,
    local_checkpoint: JsValue<'t>,
    predecessors: JsValue<'t>,
) -> KeyingResult<IdentityStateHead<'t>> {
    let (head, checkpoint) = match identity_checkpoint_standing(head, local_checkpoint)? {
        IdentityCheckpointStanding::Settled(head) => return Ok(head),
        IdentityCheckpointStanding::Ahead(head, checkpoint) => (head, checkpoint),
    };
    let mut expected_version = checkpoint.version + 1.0;
    let mut expected_previous_hash = checkpoint.state_hash;
    let chain = normalize_predecessors(predecessors)?;
    for link in chain.iter().chain(core::iter::once(&head)) {
        if link.identity_id != checkpoint.identity_id {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "identity state checkpoint predecessor identity mismatch",
            );
        }
        #[expect(
            clippy::float_cmp,
            reason = "versions are integers, compared as the TypeScript compares them"
        )]
        if link.version != expected_version
            || link.previous_state_hash != Some(expected_previous_hash)
        {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "identity state chain does not extend the local checkpoint",
            );
        }
        expected_version += 1.0;
        expected_previous_hash = link.state_hash;
    }
    Ok(head)
}
