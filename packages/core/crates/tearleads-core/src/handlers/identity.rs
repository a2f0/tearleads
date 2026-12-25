//! `IdentityService`: identity seed phrases, the identity keys they derive,
//! and the identity bundle commitment.

use tearleads_proto::v1::{
    CreateSeedPhraseRequest, CreateSeedPhraseResponse, DeriveIdentityKeyPairsRequest,
    DeriveIdentityKeyPairsResponse, IdentityKeyPairs, IdentityServiceHandler,
    NormalizeSeedPhraseRequest, NormalizeSeedPhraseResponse, SeedPhraseStatus,
    UserIdentityBundleFingerprintRequest, UserIdentityBundleFingerprintResponse,
    ValidateSeedPhraseRequest, ValidateSeedPhraseResponse,
};

use crate::CoreError;
use crate::identity::{self, SeedPhraseError};

pub(super) struct IdentityHandler;

impl From<SeedPhraseError> for SeedPhraseStatus {
    fn from(error: SeedPhraseError) -> Self {
        match error {
            SeedPhraseError::WrongWordCount => Self::WrongWordCount,
            SeedPhraseError::UnknownWord => Self::UnknownWord,
            SeedPhraseError::InvalidChecksum => Self::InvalidChecksum,
        }
    }
}

impl IdentityServiceHandler for IdentityHandler {
    type Error = CoreError;

    fn create_seed_phrase(
        &self,
        request: CreateSeedPhraseRequest,
    ) -> Result<CreateSeedPhraseResponse, Self::Error> {
        let mut seed_phrase = identity::seed_phrase_from_entropy(&request.entropy)?;
        Ok(CreateSeedPhraseResponse {
            seed_phrase: core::mem::take(&mut *seed_phrase),
        })
    }

    fn normalize_seed_phrase(
        &self,
        request: NormalizeSeedPhraseRequest,
    ) -> Result<NormalizeSeedPhraseResponse, Self::Error> {
        let mut seed_phrase = identity::normalize_seed_phrase(&request.seed_phrase);
        Ok(NormalizeSeedPhraseResponse {
            seed_phrase: core::mem::take(&mut *seed_phrase),
        })
    }

    fn validate_seed_phrase(
        &self,
        request: ValidateSeedPhraseRequest,
    ) -> Result<ValidateSeedPhraseResponse, Self::Error> {
        let status = match identity::read_seed_phrase(&request.seed_phrase) {
            Ok(_) => SeedPhraseStatus::Valid,
            Err(error) => SeedPhraseStatus::from(error),
        };
        Ok(ValidateSeedPhraseResponse {
            status: status.into(),
        })
    }

    fn derive_identity_key_pairs(
        &self,
        request: DeriveIdentityKeyPairsRequest,
    ) -> Result<DeriveIdentityKeyPairsResponse, Self::Error> {
        let mut seed_phrase = match identity::read_seed_phrase(&request.seed_phrase) {
            Ok(seed_phrase) => seed_phrase,
            Err(error) => {
                return Ok(DeriveIdentityKeyPairsResponse {
                    status: SeedPhraseStatus::from(error).into(),
                    seed_phrase: String::new(),
                    key_pairs: None,
                });
            }
        };
        let mut key_pairs = identity::derive_identity_key_pairs(&seed_phrase.entropy)?;
        Ok(DeriveIdentityKeyPairsResponse {
            status: SeedPhraseStatus::Valid.into(),
            seed_phrase: core::mem::take(&mut *seed_phrase.normalized),
            key_pairs: Some(IdentityKeyPairs {
                signing_public_key: core::mem::take(&mut key_pairs.signing_public_key),
                signing_secret_key: core::mem::take(&mut *key_pairs.signing_secret_key),
                encapsulation_public_key: core::mem::take(&mut key_pairs.encapsulation_public_key),
                encapsulation_secret_key: core::mem::take(&mut *key_pairs.encapsulation_secret_key),
            }),
        })
    }

    fn user_identity_bundle_fingerprint(
        &self,
        request: UserIdentityBundleFingerprintRequest,
    ) -> Result<UserIdentityBundleFingerprintResponse, Self::Error> {
        Ok(UserIdentityBundleFingerprintResponse {
            fingerprint: identity::user_identity_bundle_fingerprint(
                &request.identity_trust_domain,
                &request.user_id,
                &request.signing_public_key,
                &request.encapsulation_public_key,
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use tearleads_proto::v1::ErrorCode;

    use super::*;
    use crate::encode_lower_hex;
    use crate::handlers::testing::rpc_call;
    use crate::hash::sha256_bytes;

    const ZERO_ENTROPY_PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

    fn status_of(seed_phrase: &str) -> i32 {
        rpc_call::<ValidateSeedPhraseRequest, ValidateSeedPhraseResponse>(
            "tearleads.core.v1.IdentityService/ValidateSeedPhrase",
            &ValidateSeedPhraseRequest {
                seed_phrase: seed_phrase.to_owned(),
            },
        )
        .unwrap()
        .status
    }

    fn derive(seed_phrase: &str) -> DeriveIdentityKeyPairsResponse {
        rpc_call(
            "tearleads.core.v1.IdentityService/DeriveIdentityKeyPairs",
            &DeriveIdentityKeyPairsRequest {
                seed_phrase: seed_phrase.to_owned(),
            },
        )
        .unwrap()
    }

    #[test]
    fn create_seed_phrase_encodes_host_entropy_and_refuses_other_lengths() {
        let resp: CreateSeedPhraseResponse = rpc_call(
            "tearleads.core.v1.IdentityService/CreateSeedPhrase",
            &CreateSeedPhraseRequest {
                entropy: vec![0u8; 32],
            },
        )
        .unwrap();
        assert_eq!(resp.seed_phrase, ZERO_ENTROPY_PHRASE);

        for length in [0usize, 16, 31, 33, 64] {
            let err = rpc_call::<CreateSeedPhraseRequest, CreateSeedPhraseResponse>(
                "tearleads.core.v1.IdentityService/CreateSeedPhrase",
                &CreateSeedPhraseRequest {
                    entropy: vec![0u8; length],
                },
            )
            .unwrap_err();
            assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
            assert!(err.message.contains("must be 32 bytes"), "length {length}");
        }
    }

    #[test]
    fn normalize_seed_phrase_lowercases_and_joins_without_validating() {
        let resp: NormalizeSeedPhraseResponse = rpc_call(
            "tearleads.core.v1.IdentityService/NormalizeSeedPhrase",
            &NormalizeSeedPhraseRequest {
                seed_phrase: "  Not\u{3000}A  \n PHRASE ".to_owned(),
            },
        )
        .unwrap();
        assert_eq!(resp.seed_phrase, "not a phrase");
    }

    #[test]
    fn validate_seed_phrase_reports_each_refusal() {
        assert_eq!(
            status_of(&ZERO_ENTROPY_PHRASE.to_uppercase()),
            i32::from(SeedPhraseStatus::Valid)
        );
        assert_eq!(
            status_of("abandon art"),
            i32::from(SeedPhraseStatus::WrongWordCount)
        );
        assert_eq!(
            status_of(&ZERO_ENTROPY_PHRASE.replace("art", "bitcoin")),
            i32::from(SeedPhraseStatus::UnknownWord)
        );
        assert_eq!(
            status_of(&ZERO_ENTROPY_PHRASE.replace("art", "abandon")),
            i32::from(SeedPhraseStatus::InvalidChecksum)
        );
    }

    #[test]
    fn derive_identity_key_pairs_returns_keys_only_for_a_valid_phrase() {
        let resp = derive(&format!("  {}\n", ZERO_ENTROPY_PHRASE.to_uppercase()));
        assert_eq!(resp.status, i32::from(SeedPhraseStatus::Valid));
        assert_eq!(resp.seed_phrase, ZERO_ENTROPY_PHRASE);
        let key_pairs = resp.key_pairs.as_ref().unwrap();
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&key_pairs.signing_public_key)),
            "d7455d9e8f93c3e330e14cc0e20ddd7263684dff31e0109379c8db561fe03ab8"
        );
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&key_pairs.encapsulation_secret_key)),
            "7d11d9d3627cc38c4ffa46d47e2773ba7084ecb668ac58efbdeb03d24d2d35d8"
        );

        for (seed_phrase, status) in [
            ("abandon art".to_owned(), SeedPhraseStatus::WrongWordCount),
            (
                ZERO_ENTROPY_PHRASE.replace("art", "bitcoin"),
                SeedPhraseStatus::UnknownWord,
            ),
            (
                ZERO_ENTROPY_PHRASE.replace("art", "abandon"),
                SeedPhraseStatus::InvalidChecksum,
            ),
        ] {
            let refused = derive(&seed_phrase);
            assert_eq!(refused.status, i32::from(status));
            assert_eq!(refused.seed_phrase, "");
            assert!(refused.key_pairs.is_none());
        }
    }

    #[test]
    fn user_identity_bundle_fingerprint_matches_the_identity_link_v1_vector() {
        let resp: UserIdentityBundleFingerprintResponse = rpc_call(
            "tearleads.core.v1.IdentityService/UserIdentityBundleFingerprint",
            &UserIdentityBundleFingerprintRequest {
                identity_trust_domain: "https://api.example.test/v1".to_owned(),
                user_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                signing_public_key: vec![1u8; 2592],
                encapsulation_public_key: vec![2u8; 1568],
            },
        )
        .unwrap();
        assert_eq!(
            resp.fingerprint,
            "8d33d788d5c4f3d595c29426201bbf2975331be28c1ada9c29f80be24f21a578"
        );
    }
}
