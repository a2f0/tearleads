//! How much of a checkpoint path one request of `ContainerKeyingService`
//! carries, and when a path must be whole.

use tearleads_proto::v1::AccessManifestCheckpointPath;

use super::invalid;
use crate::CoreError;

/// The most verified manifests of a checkpoint path one request carries, as
/// `MAX_CHECKPOINT_PATH_PART` of `@tearleads/crypto` splits a longer one.
const MAX_CHECKPOINT_PATH_PART: usize = 2048;

pub(super) fn path_within_one_part(path: &AccessManifestCheckpointPath) -> Result<(), CoreError> {
    if path.predecessors.len() > MAX_CHECKPOINT_PATH_PART {
        return Err(invalid(
            "checkpoint path part is longer than a request carries",
        ));
    }
    Ok(())
}

/// Holds a manifest's checkpoint to a whole path, which names its checkpoint.
///
/// A manifest is verified against a whole path or none: a part of one would
/// leave the manifest unheld and still be answered as accepted. And a path
/// names its checkpoint, whatever value that is: a path with none would read
/// as a manifest held to nothing.
pub(super) fn whole_checkpoint_path(
    checkpoint: Option<&AccessManifestCheckpointPath>,
) -> Result<(), CoreError> {
    if checkpoint.is_some_and(|path| path.more || path.resume.is_some()) {
        return Err(invalid("checkpoint must be a whole path"));
    }
    if checkpoint.is_some_and(|path| path.local_checkpoint.is_none()) {
        return Err(invalid("local_checkpoint is required"));
    }
    checkpoint.map_or(Ok(()), path_within_one_part)
}
