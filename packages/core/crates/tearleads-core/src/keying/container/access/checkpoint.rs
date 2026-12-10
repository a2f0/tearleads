//! Access manifest checkpoints: the local-checkpoint half of `checkpoints.ts`
//! of `@tearleads/crypto`.

use super::cited::Cited;
use crate::keying::enums::{AccessObjectKind, normalize_access_object_kind};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_positive_integer, read_string,
};
use crate::keying::{
    JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

const LABEL: &str = "access manifest checkpoint";

/// The last manifest of an object that a device accepted.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AccessManifestCheckpoint<'t> {
    /// The kind of object.
    pub object_kind: AccessObjectKind,
    /// The object.
    pub object_id: JsString<'t>,
    /// The organization the object belongs to.
    pub organization_id: JsString<'t>,
    /// The manifest's epoch.
    pub epoch: f64,
    /// The manifest's hash.
    pub manifest_hash: &'t str,
}

impl<'t> AccessManifestCheckpoint<'t> {
    /// `normalizeAccessManifestCheckpoint`: the checkpoint `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a checkpoint requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "epoch",
                "manifestHash",
                "objectId",
                "objectKind",
                "organizationId",
            ],
            LABEL,
        )?;
        Ok(Self {
            object_kind: normalize_access_object_kind(record.get("objectKind"), LABEL)?,
            object_id: read_string(record, "objectId", LABEL)?,
            organization_id: read_string(record, "organizationId", LABEL)?,
            epoch: read_positive_integer(record, "epoch", LABEL)?,
            manifest_hash: read_hash_string(record, "manifestHash", LABEL)?,
        })
    }
}

/// One verified manifest as a checkpoint check reads it: its checkpoint and
/// the manifest it follows. These are fields of evidence another verifier
/// accepted, so each is compared and none is judged.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AccessManifestLink<'e> {
    /// The kind of object.
    pub object_kind: Cited<'e>,
    /// The object.
    pub object_id: Cited<'e>,
    /// The organization the object belongs to.
    pub organization_id: Cited<'e>,
    /// The manifest's epoch, or `None` for a value that is no number.
    pub epoch: Option<f64>,
    /// The manifest's hash.
    pub manifest_hash: Cited<'e>,
    /// The hash of the manifest it follows.
    pub previous_manifest_hash: Cited<'e>,
}

impl AccessManifestLink<'_> {
    fn is_of(&self, checkpoint: &AccessManifestCheckpoint<'_>) -> bool {
        self.object_kind.is(checkpoint.object_kind.as_str())
            && self.object_id.is(checkpoint.object_id)
            && self.organization_id.is(checkpoint.organization_id)
    }
}

/// Where a checkpoint path resumes: what its next manifest must be.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChainResume<'e> {
    /// The epoch the next manifest must have.
    pub expected_epoch: f64,
    /// The manifest the next manifest must follow.
    pub expected_previous_manifest_hash: Cited<'e>,
}

/// The local checkpoint a manifest is held to, and the verified manifests
/// between the two.
#[derive(Debug, Clone, Copy)]
pub struct AccessManifestCheckpointPath<'t, 'e> {
    /// The checkpoint as its caller holds it. A value that is not truthy is
    /// no checkpoint, and nothing is checked.
    pub local_checkpoint: JsValue<'t>,
    /// The verified manifests after the checkpoint, oldest first.
    pub predecessors: &'e [AccessManifestLink<'e>],
    /// Set for every part of a path but its first: where the part before
    /// this one left off.
    pub resume: Option<ChainResume<'e>>,
    /// Whether more of the path follows in another call. The manifest being
    /// checked is then not yet held to the path.
    pub more: bool,
}

/// Holds `current` to an already-normalized local [`AccessManifestCheckpoint`].
///
/// Internal helper called by [`check_access_manifest_local_checkpoint`] after
/// normalizing `path.local_checkpoint`, and exposed `#[doc(hidden)]` so
/// bounded model checkers (Kani) can verify the exact production
/// object-binding, anti-rollback, same-epoch equivocation, and sequential
/// `epoch + 1` hash-chaining logic without JSON parsing overhead. Callers
/// outside Kani must use [`check_access_manifest_local_checkpoint`] or pass a
/// checkpoint produced by [`AccessManifestCheckpoint::normalize`].
///
/// # Errors
///
/// Refuses unnormalized checkpoints (`InvalidShape`), mismatched objects,
/// rollbacks (`epoch < checkpoint.epoch`), same-epoch equivocation, invalid
/// resume cursors, empty multi-part paths, and predecessor chains that fail to
/// advance sequentially by `+1` epoch and match `previous_manifest_hash`.
#[doc(hidden)]
pub fn check_normalized_access_manifest_local_checkpoint<'e>(
    current: &AccessManifestLink<'e>,
    checkpoint: &AccessManifestCheckpoint<'_>,
    predecessors: &'e [AccessManifestLink<'e>],
    resume: Option<ChainResume<'e>>,
    more: bool,
) -> KeyingResult<Option<ChainResume<'e>>> {
    if !checkpoint.epoch.is_finite()
        || checkpoint.epoch.fract() != 0.0
        || checkpoint.epoch < 1.0
        || checkpoint.object_id.as_str().is_empty()
        || checkpoint.organization_id.as_str().is_empty()
        || checkpoint.manifest_hash.is_empty()
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "access manifest checkpoint must be normalized",
        );
    }
    let mut expected = if let Some(resume) = resume {
        // A path resumes past its checkpoint, where the part before it ended.
        if !resume.expected_epoch.is_finite()
            || resume.expected_epoch.fract() != 0.0
            || resume.expected_epoch <= checkpoint.epoch
        {
            return refuse_error("checkpoint path resumes before its checkpoint");
        }
        resume
    } else {
        if !current.is_of(checkpoint) {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "access manifest checkpoint does not match current object",
            );
        }
        if current.epoch.is_some_and(|epoch| epoch < checkpoint.epoch) {
            return refuse(
                KeyingVerificationCode::Rollback,
                "access manifest is older than the local checkpoint",
            );
        }
        if current.epoch == Some(checkpoint.epoch) {
            if !current.manifest_hash.is(checkpoint.manifest_hash) {
                return refuse(
                    KeyingVerificationCode::Equivocation,
                    "access manifest conflicts with the local checkpoint",
                );
            }
            return Ok(None);
        }
        ChainResume {
            expected_epoch: checkpoint.epoch + 1.0,
            expected_previous_manifest_hash: Cited::Text(checkpoint.manifest_hash),
        }
    };
    // What is returned names a link's hash, which is evidence, and never the
    // checkpoint's, which is the artifact's.
    let mut advanced: Option<ChainResume<'e>> = None;
    let last = (!more).then_some(current);
    for link in predecessors.iter().chain(last) {
        if !link.is_of(checkpoint) {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "access manifest checkpoint predecessor object mismatch",
            );
        }
        if link.epoch != Some(expected.expected_epoch)
            || !link
                .previous_manifest_hash
                .same(expected.expected_previous_manifest_hash)
        {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "access manifest chain does not extend the local checkpoint",
            );
        }
        let next = ChainResume {
            expected_epoch: expected.expected_epoch + 1.0,
            expected_previous_manifest_hash: link.manifest_hash,
        };
        advanced = Some(next);
        expected = next;
    }
    if !more {
        return Ok(None);
    }
    // A part that carries nothing would be answered as a path that is
    // settled, so it is a caller's fault and not an answer.
    advanced.map_or_else(
        || refuse_error("checkpoint path crossed an empty part"),
        |resume| Ok(Some(resume)),
    )
}

/// `verifyAccessManifestLocalCheckpoint`: holds `current` to the local
/// checkpoint. A manifest at the checkpoint's epoch must be the checkpoint's;
/// a later one must be reached from it through `path.predecessors`, each
/// manifest following the one before.
///
/// Returns where the path resumes when `path.more` is set and the path so far
/// extends the checkpoint, and `None` otherwise.
///
/// # Errors
///
/// The refusal the TypeScript gives: for a checkpoint that is not one, of
/// another object, ahead of `current`, or in conflict with it, and for a path
/// that does not lead from the checkpoint to `current`.
pub fn check_access_manifest_local_checkpoint<'e>(
    current: &AccessManifestLink<'e>,
    path: &AccessManifestCheckpointPath<'_, 'e>,
) -> KeyingResult<Option<ChainResume<'e>>> {
    if !path.local_checkpoint.is_truthy() {
        return Ok(None);
    }
    let checkpoint = AccessManifestCheckpoint::normalize(path.local_checkpoint)?;
    check_normalized_access_manifest_local_checkpoint(
        current,
        &checkpoint,
        path.predecessors,
        path.resume,
        path.more,
    )
}
