//! What the keying handlers hold a request to before they read it: how much
//! text it may carry, and when a checkpoint path must be whole.

use tearleads_proto::v1::{AccessManifestCheckpointPath, ArtifactJson, JsValueKind, JsValueNote};

use crate::CoreError;
use crate::keying::{JsValue, KeyingRefusal, KeyingResult, read_artifact};

/// The label the serializer of `@tearleads/crypto` names a value by. A
/// normalizer's answer is canonical JSON, so one that is not is refused in
/// the serializer's words.
pub(super) const ANSWER: &str = "payload";

/// The most verified manifests of a checkpoint path one request carries, as
/// `MAX_CHECKPOINT_PATH_PART` of `@tearleads/crypto` splits a longer one.
const MAX_CHECKPOINT_PATH_PART: usize = 2048;

/// The RPC error of a request that is not well-formed.
pub(super) fn invalid(problem: &str) -> CoreError {
    CoreError::InvalidArgument(problem.to_owned())
}

/// [`read_artifact`] for a reader that may find the request itself malformed.
///
/// What is wrong with a request is an RPC error and the whole answer. It is
/// kept apart from the verifier's own, which [`read_artifact`] must see as
/// the value or the refusal it is.
pub(super) fn judge_artifact<T>(
    artifact: Option<&ArtifactJson>,
    field: &str,
    judge: impl for<'t> FnOnce(JsValue<'t>) -> Result<KeyingResult<T>, CoreError>,
) -> Result<KeyingResult<T>, CoreError> {
    let mut malformed = None;
    let answer = read_artifact(artifact, field, |value| {
        judge(value).unwrap_or_else(|error| {
            // No caller is answered with this refusal: the error is.
            malformed = Some(error);
            Err(KeyingRefusal::error("a malformed request has no answer"))
        })
    })?;
    malformed.map_or(Ok(answer), Err)
}

/// An artifact a request does not carry, read as `undefined`.
pub(super) fn absent() -> ArtifactJson {
    ArtifactJson {
        json: "null".to_owned(),
        notes: vec![JsValueNote {
            path: Vec::new(),
            kind: JsValueKind::Undefined.into(),
            utf16: Vec::new(),
        }],
    }
}

/// What an artifact counts toward a bound: its text and what its notes
/// carry, as the reader of one artifact counts them.
pub(super) fn carried_bytes(artifact: &ArtifactJson) -> usize {
    artifact
        .notes
        .iter()
        .fold(artifact.json.len(), |bytes, note| {
            let path = note
                .path
                .iter()
                .fold(0_usize, |sum, segment| sum.saturating_add(segment.len()));
            bytes.saturating_add(path).saturating_add(note.utf16.len())
        })
}

/// Holds `carried`, the artifacts of `what`, and the `beside_bytes` of text
/// it carries beside them to `most` bytes together. An artifact the request
/// does not carry, read as `undefined`, is none of its text.
pub(super) fn within_bytes(
    most: usize,
    what: &str,
    beside_bytes: usize,
    carried: &[Option<&ArtifactJson>],
) -> Result<(), CoreError> {
    let bytes = carried
        .iter()
        .flatten()
        .fold(beside_bytes, |bytes, artifact| {
            bytes.saturating_add(carried_bytes(artifact))
        });
    if bytes > most {
        return Err(CoreError::InvalidArgument(
            [what, " is larger than a keying request carries"].concat(),
        ));
    }
    Ok(())
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::testing::{artifact, noted_artifact};

    /// Judges `{"count":-0}`, which JSON text can only approximate, by its count.
    fn judge_negative_zero(
        judge: fn(f64) -> Result<KeyingResult<f64>, CoreError>,
    ) -> Result<KeyingResult<f64>, CoreError> {
        let count = noted_artifact(r#"{"count":0}"#, &["count"], JsValueKind::NegativeZero, &[]);
        judge_artifact(Some(&count), "count", |value| {
            judge(value.as_record().unwrap().get("count").as_number().unwrap())
        })
    }

    #[test]
    fn what_is_wrong_with_a_request_is_the_whole_answer() {
        let malformed = judge_negative_zero(|_| Err(invalid("count is out of order")));
        let Err(CoreError::InvalidArgument(problem)) = malformed else {
            panic!("expected an RPC error, got {malformed:?}");
        };
        assert_eq!(problem, "count is out of order");
        assert!(judge_artifact(None, "count", |_| Ok(Ok(()))).is_err());
    }

    #[test]
    fn a_verifier_is_answered_for_as_read_artifact_answers_for_it() {
        // It accepted another value than the artifact holds.
        let approximated = judge_negative_zero(|count| Ok(Ok(count)));
        assert!(approximated.unwrap().is_err());
        let refused = judge_negative_zero(|_| Ok(Err(KeyingRefusal::error("too few"))));
        assert_eq!(refused.unwrap(), Err(KeyingRefusal::error("too few")));
        let text = artifact(r#"{"count":1}"#);
        let accepted = judge_artifact(Some(&text), "count", |value| Ok(Ok(value.is_null())));
        assert_eq!(accepted.unwrap(), Ok(false));
    }
}
