//! Protobuf handlers for `EngineIdentityService`. They run before a database is open,
//! so they take nothing from the host but random bytes.

use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{
    IdentityCheckError, IdentityKeyPairs, SEED_PHRASE_ENTROPY_BYTES, check_identity_key_pairs,
    derive_identity_key_pairs, read_seed_phrase, seed_phrase_from_entropy,
};
use tearleads_core::pqc::ML_KEM1024_ENCAPS_SEED_BYTES;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    CheckIdentityRequest, CheckIdentityResponse, CreateIdentityRequest, CreateIdentityResponse,
    DeriveIdentityRequest, DeriveIdentityResponse, EngineIdentityServiceHandler,
    IdentityCheckStatus,
};
use tearleads_proto::v1::{ErrorCode, IdentityKeyPairs as ProtoKeyPairs, SeedPhraseStatus};
use zeroize::Zeroizing;

use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError};

fn internal(message: impl Into<String>) -> EngineProtoError {
    EngineProtoError {
        code: ErrorCode::Internal,
        message: message.into(),
    }
}

fn random_bytes<const N: usize>(
    host: &impl EngineHostCallbacks,
) -> Result<Zeroizing<[u8; N]>, EngineProtoError> {
    let mut bytes = Zeroizing::new([0_u8; N]);
    host.fill_random(&mut *bytes)
        .map_err(|err| internal(err.to_string()))?;
    Ok(bytes)
}

fn encode_keys(mut keys: IdentityKeyPairs, public_only: bool) -> ProtoKeyPairs {
    let secret = |key: &mut Vec<u8>| {
        if public_only {
            Vec::new()
        } else {
            core::mem::take(key)
        }
    };
    ProtoKeyPairs {
        signing_public_key: core::mem::take(&mut keys.signing_public_key),
        signing_secret_key: secret(&mut keys.signing_secret_key),
        encapsulation_public_key: core::mem::take(&mut keys.encapsulation_public_key),
        encapsulation_secret_key: secret(&mut keys.encapsulation_secret_key),
    }
}

const fn check_status(error: IdentityCheckError) -> IdentityCheckStatus {
    match error {
        IdentityCheckError::SigningKeyUnusable => IdentityCheckStatus::SigningKeyUnusable,
        IdentityCheckError::SigningKeysDiffer => IdentityCheckStatus::SigningKeysDiffer,
        IdentityCheckError::EncapsulationKeysDiffer => IdentityCheckStatus::EncapsulationKeysDiffer,
        IdentityCheckError::SeedPhraseInvalid => IdentityCheckStatus::SeedPhraseInvalid,
        IdentityCheckError::SeedPhraseDiffers => IdentityCheckStatus::SeedPhraseDiffers,
    }
}

impl<H: EngineHostCallbacks> EngineIdentityServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn create_identity(
        &mut self,
        _request: CreateIdentityRequest,
    ) -> Result<CreateIdentityResponse, Self::Error> {
        let entropy = random_bytes::<SEED_PHRASE_ENTROPY_BYTES>(self.host)?;
        let mut seed_phrase = seed_phrase_from_entropy(entropy.as_slice())
            .map_err(|err| internal(err.to_string()))?;
        let keys = derive_identity_key_pairs(&entropy).map_err(|err| internal(err.to_string()))?;
        Ok(CreateIdentityResponse {
            seed_phrase: core::mem::take(&mut *seed_phrase),
            signing_fingerprint: hex_lower(&sha256_bytes(&keys.signing_public_key)),
            key_pairs: Some(encode_keys(keys, false)),
        })
    }

    fn derive_identity(
        &mut self,
        request: DeriveIdentityRequest,
    ) -> Result<DeriveIdentityResponse, Self::Error> {
        let mut phrase = match read_seed_phrase(&request.seed_phrase) {
            Ok(phrase) => phrase,
            Err(error) => {
                return Ok(DeriveIdentityResponse {
                    status: SeedPhraseStatus::from(error).into(),
                    seed_phrase: String::new(),
                    key_pairs: None,
                    signing_fingerprint: String::new(),
                });
            }
        };
        let keys =
            derive_identity_key_pairs(&phrase.entropy).map_err(|err| internal(err.to_string()))?;
        Ok(DeriveIdentityResponse {
            status: SeedPhraseStatus::Valid.into(),
            seed_phrase: if request.public_only {
                String::new()
            } else {
                core::mem::take(&mut *phrase.normalized)
            },
            signing_fingerprint: hex_lower(&sha256_bytes(&keys.signing_public_key)),
            key_pairs: Some(encode_keys(keys, request.public_only)),
        })
    }

    fn check_identity(
        &mut self,
        mut request: CheckIdentityRequest,
    ) -> Result<CheckIdentityResponse, Self::Error> {
        let mut given = request.key_pairs.take().ok_or_else(|| {
            EngineProtoError::invalid_argument("missing required field 'keyPairs'")
        })?;
        let keys = IdentityKeyPairs {
            signing_public_key: core::mem::take(&mut given.signing_public_key),
            signing_secret_key: Zeroizing::new(core::mem::take(&mut given.signing_secret_key)),
            encapsulation_public_key: core::mem::take(&mut given.encapsulation_public_key),
            encapsulation_secret_key: Zeroizing::new(core::mem::take(
                &mut given.encapsulation_secret_key,
            )),
        };
        let randomness = random_bytes::<ML_KEM1024_ENCAPS_SEED_BYTES>(self.host)?;
        let signing_fingerprint = hex_lower(&sha256_bytes(&keys.signing_public_key));
        let checked = check_identity_key_pairs(&keys, request.seed_phrase.as_deref(), &randomness);
        let (status, seed_phrase) = match checked {
            Ok(phrase) => (
                IdentityCheckStatus::Valid,
                phrase.map(|mut phrase| core::mem::take(&mut *phrase)),
            ),
            Err(error) => (check_status(error), None),
        };
        Ok(CheckIdentityResponse {
            status: status.into(),
            signing_fingerprint,
            seed_phrase,
        })
    }
}

#[cfg(test)]
#[path = "tests_proto_identity.rs"]
mod tests;
