//! Signatures a verifier's answer depends on.
//!
//! The core checks structure, hashes, order, and authorization. It never
//! checks a signature: where a TypeScript verifier checked one, its port
//! records a [`SignatureObligation`] and goes on as if the signature held.
//! The adapter in `@tearleads/crypto` checks the obligations, in order,
//! through the signing functions it has always used, and trusts the answer
//! only when every one holds. A verifier's order of refusal is kept: a
//! refusal reached before a signature is the whole answer, and one reached
//! after it travels with the obligations recorded so far, behind them.

use tearleads_proto::v1 as proto;

use super::base64::decode_canonical_base64_of_length;
use super::error::KeyingRefusal;
use super::limits::ML_DSA87_SIGNATURE_BYTES;

/// One signature left to check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignatureObligation {
    /// The signature.
    pub signature: Vec<u8>,
    /// The bytes it must cover.
    pub message: Vec<u8>,
    /// The key it must verify under.
    pub public_key: Vec<u8>,
    /// What the verifier refuses with when it does not verify.
    pub failure: KeyingRefusal,
}

impl From<SignatureObligation> for proto::SignatureObligation {
    fn from(obligation: SignatureObligation) -> Self {
        Self {
            signature: obligation.signature,
            message: obligation.message,
            public_key: obligation.public_key,
            failure: Some(obligation.failure.into()),
        }
    }
}

/// The signatures a verifier has reached, in the order it reached them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Obligations {
    items: Vec<SignatureObligation>,
}

impl Obligations {
    /// No obligations yet.
    #[must_use]
    pub const fn new() -> Self {
        Self { items: Vec::new() }
    }

    /// Records that `signature` must verify over `message` under
    /// `public_key`, and that the verifier refuses with `failure` if it does
    /// not. Call it where the TypeScript verifier checks the signature.
    pub fn require(
        &mut self,
        signature: Vec<u8>,
        message: Vec<u8>,
        public_key: &[u8],
        failure: KeyingRefusal,
    ) {
        self.items.push(SignatureObligation {
            signature,
            message,
            public_key: public_key.to_vec(),
            failure,
        });
    }

    /// The obligations recorded so far, in order.
    #[must_use]
    pub fn as_slice(&self) -> &[SignatureObligation] {
        &self.items
    }

    /// The obligations as a response carries them.
    #[must_use]
    pub fn into_wire(self) -> Vec<proto::SignatureObligation> {
        self.items.into_iter().map(Into::into).collect()
    }
}

/// The bytes of an ML-DSA-87 signature an artifact spells in base64, as
/// `decodeCanonicalSignature` of `@tearleads/crypto` decodes one: canonical
/// base64 of exactly the signature's length. `None` for any other text, which
/// the verifier refuses in its own words.
#[must_use]
pub fn decode_canonical_signature(text: &str) -> Option<Vec<u8>> {
    decode_canonical_base64_of_length(text, ML_DSA87_SIGNATURE_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keying::error::KeyingVerificationCode;

    fn refusal(message: &str) -> KeyingRefusal {
        KeyingRefusal::verification(KeyingVerificationCode::SignatureMismatch, message)
    }

    #[test]
    fn obligations_reach_the_wire_in_the_order_they_were_recorded() {
        let mut obligations = Obligations::new();
        obligations.require(vec![1], vec![2], &[3], refusal("first"));
        obligations.require(vec![4], vec![5], &[6], refusal("second"));
        assert_eq!(obligations.as_slice().len(), 2);

        let wire = obligations.into_wire();
        let fields: Vec<_> = wire
            .iter()
            .map(|obligation| {
                let failure = obligation.failure.as_ref().unwrap();
                assert_eq!(
                    failure.kind,
                    i32::from(proto::KeyingErrorKind::Verification)
                );
                assert_eq!(
                    failure.code,
                    i32::from(proto::KeyingVerificationCode::SignatureMismatch)
                );
                (
                    obligation.signature.as_slice(),
                    obligation.message.as_slice(),
                    obligation.public_key.as_slice(),
                    failure.message.as_str(),
                )
            })
            .collect();
        assert_eq!(
            fields,
            [
                (&[1][..], &[2][..], &[3][..], "first"),
                (&[4][..], &[5][..], &[6][..], "second"),
            ]
        );
    }

    #[test]
    fn a_signature_is_canonical_base64_of_the_signature_length() {
        let mut text = "A".repeat(ML_DSA87_SIGNATURE_BYTES.div_ceil(3) * 4 - 4);
        text.push_str("AA==");
        assert_eq!(
            decode_canonical_signature(&text),
            Some(vec![0; ML_DSA87_SIGNATURE_BYTES])
        );
        // One character too many bits: the last byte's spare bits are set.
        let mut loose = text.clone();
        loose.replace_range(text.len() - 3..text.len() - 2, "B");
        assert_eq!(decode_canonical_signature(&loose), None);
        assert_eq!(decode_canonical_signature(&text.replace("==", "")), None);
        assert_eq!(decode_canonical_signature(&format!("{text}AAAA")), None);
        assert_eq!(decode_canonical_signature(&format!(" {text}")), None);
        assert_eq!(decode_canonical_signature(""), None);
    }
}
