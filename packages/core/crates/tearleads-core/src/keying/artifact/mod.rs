//! The untrusted artifacts of a keying request: reading one as the JavaScript
//! value it was, and writing what was read into canonical JSON.
//!
//! What the JSON text of an artifact holds, and the notes that say where it
//! holds a stand-in, are private to this module. A verifier reaches an
//! artifact only through [`read_artifact`], as a [`JsValue`], and hands what
//! it read to the serializer only as a [`Draft`]: it cannot take a stand-in
//! for the value it stands for.

mod draft;
mod notes;
mod value;

use tearleads_proto::v1 as proto;

pub use self::draft::{
    Draft, canonical_text, domain_frame, domain_hash, normalize_canonical_json_value,
};
pub use self::notes::JsValueKind;
use self::notes::note_tree;
use self::value::Hazards;
pub use self::value::{JsArray, JsRecord, JsString, JsType, JsValue};
use super::error::{KeyingRefusal, KeyingResult, KeyingVerificationCode};
use super::limits::{
    MAX_KEYING_ARTIFACT_JSON_BYTES, MAX_KEYING_ARTIFACT_NOTES, MAX_KEYING_ARTIFACT_VALUES,
};
use crate::CoreError;
use crate::canonical::{CanonicalJson, parse_canonical_json_within};

/// What a verifier that accepted is answered with when it was handed a value
/// the JSON text only approximates. A verifier written to its TypeScript
/// refuses such a value itself, with the TypeScript's message; this refusal
/// is what stands between a verifier that does not and an accepted artifact.
const APPROXIMATED_VALUE: &str =
    "artifact holds a lone surrogate or a negative zero where its verifier accepts neither";

struct Artifact<'a> {
    json: CanonicalJson<'a>,
    hazards: Hazards,
}

impl<'a> Artifact<'a> {
    #[inline(never)]
    fn read(message: Option<&'a proto::ArtifactJson>, field: &str) -> Result<Self, CoreError> {
        let invalid = |problem: &str| CoreError::InvalidArgument(format!("{field} {problem}"));
        let message = message.ok_or_else(|| invalid("is required"))?;
        // What the notes carry counts as the text does: a path is spelled in
        // each note below it, and a property the text leaves out only there.
        let carried = message.notes.iter().fold(0_usize, |bytes, note| {
            let path = note
                .path
                .iter()
                .fold(0_usize, |sum, segment| sum.saturating_add(segment.len()));
            bytes.saturating_add(path).saturating_add(note.utf16.len())
        });
        if message.json.len().saturating_add(carried) > MAX_KEYING_ARTIFACT_JSON_BYTES
            || message.notes.len() > MAX_KEYING_ARTIFACT_NOTES
        {
            return Err(invalid("is larger than a keying request may carry"));
        }
        // The adapter writes the text from a value it has scanned, so a text
        // that does not read is a malformed request and not a refusal.
        let json = parse_canonical_json_within(&message.json, MAX_KEYING_ARTIFACT_VALUES)
            .map_err(|refusal| invalid(&format!("is not canonical JSON: {refusal}")))?;
        let notes = note_tree(&json, &message.notes, field)?;
        Ok(Self {
            json,
            hazards: Hazards::new(notes),
        })
    }
}

impl Artifact<'_> {
    fn root(&self) -> JsValue<'_> {
        JsValue::root(&self.json, &self.hazards)
    }
}

#[inline(never)]
fn read_all_artifacts<'a>(
    artifacts: &[(Option<&'a proto::ArtifactJson>, &str)],
) -> Result<Vec<Artifact<'a>>, CoreError> {
    let mut read = Vec::with_capacity(artifacts.len());
    for &(message, field) in artifacts {
        read.push(Artifact::read(message, field)?);
    }
    Ok(read)
}

#[inline(never)]
fn approximated_refusal(artifacts: &[Artifact<'_>]) -> Option<KeyingRefusal> {
    artifacts
        .iter()
        .any(|artifact| artifact.hazards.handed_out_an_approximation())
        .then(|| {
            KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, APPROXIMATED_VALUE)
        })
}

/// The answer of a verifier that read `artifacts`: its own, unless it
/// accepted after a reader handed it an approximated value.
fn settle<T>(artifacts: &[Artifact<'_>], answer: KeyingResult<T>) -> KeyingResult<T> {
    if answer.is_ok()
        && let Some(refusal) = approximated_refusal(artifacts)
    {
        return Err(refusal);
    }
    answer
}

/// Reads the artifact of a request and runs `verify` on it.
///
/// `field` is the name of the artifact's request field, which names it in an
/// RPC error. `verify` gets the artifact as a [`JsValue`] and returns what
/// the TypeScript verifier would: its value or its refusal.
///
/// A value `verify` returns is passed on unless a reader handed it a string
/// with a lone surrogate or a negative zero. The JSON text holds a stand-in
/// for each, so a verifier that accepts after reading one has accepted
/// another value than the artifact holds; its answer becomes an
/// `invalid_shape` refusal. This is a backstop: a verifier ported with its
/// vectors refuses such a value first, as its TypeScript does.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] for a request that is not
/// well-formed: an artifact that is absent, larger than a keying request may
/// carry, not canonical JSON, or whose notes do not fit its text.
pub fn read_artifact<T>(
    artifact: Option<&proto::ArtifactJson>,
    field: &str,
    verify: impl for<'t> FnOnce(JsValue<'t>) -> KeyingResult<T>,
) -> Result<KeyingResult<T>, CoreError> {
    let artifact = Artifact::read(artifact, field)?;
    let answer = verify(artifact.root());
    Ok(settle(core::slice::from_ref(&artifact), answer))
}

#[inline(never)]
fn read_artifact_roots<'a>(read: &'a [Artifact<'a>]) -> Vec<JsValue<'a>> {
    read.iter().map(Artifact::root).collect()
}

#[inline(never)]
fn lost_artifact_error() -> CoreError {
    CoreError::InvalidArgument("keying request lost an artifact".to_owned())
}

/// [`read_artifact`] for a request with several artifacts, each given with
/// the name of its request field. `verify` gets them in order.
///
/// Give each value whose depth is its own a field of its own: depth is
/// counted from an artifact's root, so a value sent inside another artifact
/// has less of it.
///
/// # Errors
///
/// As [`read_artifact`].
pub fn read_artifacts<const N: usize, T>(
    artifacts: [(Option<&proto::ArtifactJson>, &str); N],
    verify: impl for<'t> FnOnce([JsValue<'t>; N]) -> KeyingResult<T>,
) -> Result<KeyingResult<T>, CoreError> {
    let read = read_all_artifacts(&artifacts)?;
    let Ok(roots) = <[JsValue<'_>; N]>::try_from(read_artifact_roots(&read)) else {
        return Err(lost_artifact_error());
    };
    let answer = verify(roots);
    Ok(settle(&read, answer))
}
