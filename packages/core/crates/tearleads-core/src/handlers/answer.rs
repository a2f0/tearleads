//! How a keying handler answers: with the value a verifier accepted or the
//! refusal it gave, as the two cases of its response's `outcome`.

use tearleads_proto::v1::KeyingRefusal;

use crate::keying::KeyingResult;

/// The outcome of `answer`: `value` of what was accepted, or `refusal`.
pub(super) fn outcome_of<Value, Refused: Into<KeyingRefusal>, Outcome>(
    answer: Result<Value, Refused>,
    value: impl FnOnce(Value) -> Outcome,
    refusal: impl FnOnce(KeyingRefusal) -> Outcome,
) -> Outcome {
    match answer {
        Ok(accepted) => value(accepted),
        Err(refused) => refusal(refused.into()),
    }
}

/// [`outcome_of`] an answer that is a SHA-256 digest.
pub(super) fn digest_outcome_of<Outcome>(
    answer: KeyingResult<[u8; 32]>,
    digest: impl FnOnce(Vec<u8>) -> Outcome,
    refusal: impl FnOnce(KeyingRefusal) -> Outcome,
) -> Outcome {
    outcome_of(answer, |hash| digest(hash.to_vec()), refusal)
}
