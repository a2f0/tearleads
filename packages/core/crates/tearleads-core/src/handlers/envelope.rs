//! `EnvelopeService`: AES-256-GCM and ML-KEM-1024 key wraps.

use tearleads_proto::v1::{
    AesGcmOpenRequest, AesGcmOpenResponse, AesGcmSealRequest, AesGcmSealResponse,
    EnvelopeServiceHandler, UnwrapContentKeyRequest, UnwrapContentKeyResponse, UnwrapDekRefusal,
    UnwrapDekRequest, UnwrapDekResponse, WrapContentKeyRequest, WrapContentKeyResponse,
    WrapDekRefusal, WrapDekRequest, WrapDekResponse, WrappedDek,
};

use crate::CoreError;
use crate::envelope::aead::{aes_256_gcm_open, aes_256_gcm_seal};
use crate::envelope::content_key::{unwrap_content_key, wrap_content_key};
use crate::envelope::dek::{
    DekRecipient, UnwrapDekError, WrapDekError, WrappedDekRef, unwrap_dek, wrap_dek,
};

pub(super) struct EnvelopeHandler;

/// A refused wrap is a response, not an RPC error: only ML-KEM-1024 refusing
/// a key or seed is an invalid argument.
fn wrap_dek_refusal(error: WrapDekError) -> Result<WrapDekResponse, CoreError> {
    let (refusal, index) = match error {
        WrapDekError::EmptyKey => (WrapDekRefusal::EmptyKey, 0),
        WrapDekError::NoRecipients => (WrapDekRefusal::NoRecipients, 0),
        WrapDekError::PublicKeyLength { index } => (WrapDekRefusal::PublicKeyLength, index),
        WrapDekError::DuplicateRecipient => (WrapDekRefusal::DuplicateRecipient, 0),
        WrapDekError::Core(error) => return Err(error),
    };
    Ok(WrapDekResponse {
        wrapped: Vec::new(),
        refusal: refusal.into(),
        refused_recipient_index: u32::try_from(index).unwrap_or(u32::MAX),
    })
}

fn unwrap_dek_refusal(error: UnwrapDekError) -> Result<UnwrapDekResponse, CoreError> {
    let refusal = match error {
        UnwrapDekError::SecretKeyLength => UnwrapDekRefusal::SecretKeyLength,
        UnwrapDekError::NoMatchingRecipient => UnwrapDekRefusal::NoMatchingRecipient,
        UnwrapDekError::KemCiphertextLength => UnwrapDekRefusal::KemCiphertextLength,
        UnwrapDekError::WrappedKeyTooShort => UnwrapDekRefusal::WrappedKeyTooShort,
        UnwrapDekError::AuthenticationFailed => UnwrapDekRefusal::AuthenticationFailed,
        UnwrapDekError::Core(error) => return Err(error),
    };
    Ok(UnwrapDekResponse {
        dek: Vec::new(),
        refusal: refusal.into(),
    })
}

impl EnvelopeServiceHandler for EnvelopeHandler {
    type Error = CoreError;

    fn aes_gcm_seal(&self, request: AesGcmSealRequest) -> Result<AesGcmSealResponse, Self::Error> {
        Ok(AesGcmSealResponse {
            ciphertext: aes_256_gcm_seal(
                &request.key,
                &request.iv,
                &request.plaintext,
                &request.additional_data,
            )?,
        })
    }

    fn aes_gcm_open(&self, request: AesGcmOpenRequest) -> Result<AesGcmOpenResponse, Self::Error> {
        let opened = aes_256_gcm_open(
            &request.key,
            &request.iv,
            &request.ciphertext,
            &request.additional_data,
        )?;
        Ok(match opened {
            Some(mut plaintext) => AesGcmOpenResponse {
                authenticated: true,
                plaintext: core::mem::take(&mut *plaintext),
            },
            None => AesGcmOpenResponse {
                authenticated: false,
                plaintext: Vec::new(),
            },
        })
    }

    fn wrap_dek(&self, request: WrapDekRequest) -> Result<WrapDekResponse, Self::Error> {
        let recipients: Vec<DekRecipient<'_>> = request
            .recipients
            .iter()
            .map(|recipient| DekRecipient {
                public_key: &recipient.public_key,
                encapsulation_seed: &recipient.encapsulation_seed,
            })
            .collect();
        match wrap_dek(&request.dek, &recipients) {
            Ok(wrapped) => Ok(WrapDekResponse {
                wrapped: wrapped
                    .into_iter()
                    .map(|entry| WrappedDek {
                        key_fingerprint: entry.key_fingerprint,
                        kem_ciphertext: entry.kem_ciphertext,
                        wrapped_key: entry.wrapped_key,
                    })
                    .collect(),
                refusal: WrapDekRefusal::Unspecified.into(),
                refused_recipient_index: 0,
            }),
            Err(error) => wrap_dek_refusal(error),
        }
    }

    fn unwrap_dek(&self, request: UnwrapDekRequest) -> Result<UnwrapDekResponse, Self::Error> {
        let recipients = request.recipients.iter().map(|recipient| WrappedDekRef {
            key_fingerprint: &recipient.key_fingerprint,
            kem_ciphertext: &recipient.kem_ciphertext,
            wrapped_key: &recipient.wrapped_key,
        });
        match unwrap_dek(recipients, &request.secret_key) {
            Ok(mut dek) => Ok(UnwrapDekResponse {
                dek: core::mem::take(&mut *dek),
                refusal: UnwrapDekRefusal::Unspecified.into(),
            }),
            Err(error) => unwrap_dek_refusal(error),
        }
    }

    fn wrap_content_key(
        &self,
        request: WrapContentKeyRequest,
    ) -> Result<WrapContentKeyResponse, Self::Error> {
        let wrap = wrap_content_key(
            &request.public_key,
            &request.encapsulation_seed,
            &request.content_key,
            &request.associated_data,
        )?;
        Ok(WrapContentKeyResponse {
            kem_ciphertext: wrap.kem_ciphertext,
            wrapped_key: wrap.wrapped_key,
        })
    }

    fn unwrap_content_key(
        &self,
        request: UnwrapContentKeyRequest,
    ) -> Result<UnwrapContentKeyResponse, Self::Error> {
        let opened = unwrap_content_key(
            &request.secret_key,
            &request.kem_ciphertext,
            &request.wrapped_key,
            &request.associated_data,
        )?;
        Ok(match opened {
            Some(mut content_key) => UnwrapContentKeyResponse {
                authenticated: true,
                content_key: core::mem::take(&mut *content_key),
            },
            None => UnwrapContentKeyResponse {
                authenticated: false,
                content_key: Vec::new(),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use tearleads_proto::v1::{DekRecipient as ProtoDekRecipient, ErrorCode};

    use super::*;
    use crate::envelope::testing::pattern;
    use crate::handlers::testing::rpc_call;
    use crate::pqc::ml_kem1024_keygen;

    const SERVICE: &str = "tearleads.core.v1.EnvelopeService";

    fn key_pair() -> (Vec<u8>, Vec<u8>) {
        ml_kem1024_keygen(&pattern(64, 1, 0)).unwrap()
    }

    fn recipient(public_key: &[u8]) -> ProtoDekRecipient {
        ProtoDekRecipient {
            public_key: public_key.to_vec(),
            encapsulation_seed: pattern(32, 1, 100),
        }
    }

    fn wrap(dek: &[u8], recipients: Vec<ProtoDekRecipient>) -> WrapDekResponse {
        rpc_call(
            &format!("{SERVICE}/WrapDek"),
            &WrapDekRequest {
                dek: dek.to_vec(),
                recipients,
            },
        )
        .unwrap()
    }

    fn unwrap(recipients: Vec<WrappedDek>, secret_key: &[u8]) -> UnwrapDekResponse {
        rpc_call(
            &format!("{SERVICE}/UnwrapDek"),
            &UnwrapDekRequest {
                recipients,
                secret_key: secret_key.to_vec(),
            },
        )
        .unwrap()
    }

    #[test]
    fn aes_gcm_seals_opens_and_reports_a_failed_tag_as_unauthenticated() {
        let (key, iv) = (pattern(32, 13, 1), pattern(12, 7, 3));
        let sealed: AesGcmSealResponse = rpc_call(
            &format!("{SERVICE}/AesGcmSeal"),
            &AesGcmSealRequest {
                key: key.clone(),
                iv: iv.clone(),
                plaintext: b"payload".to_vec(),
                additional_data: b"aad".to_vec(),
            },
        )
        .unwrap();
        let open = |ciphertext: &[u8], additional_data: &[u8]| {
            rpc_call::<_, AesGcmOpenResponse>(
                &format!("{SERVICE}/AesGcmOpen"),
                &AesGcmOpenRequest {
                    key: key.clone(),
                    iv: iv.clone(),
                    ciphertext: ciphertext.to_vec(),
                    additional_data: additional_data.to_vec(),
                },
            )
        };
        let opened = open(&sealed.ciphertext, b"aad").unwrap();
        assert!(opened.authenticated);
        assert_eq!(opened.plaintext, b"payload");

        let refused = open(&sealed.ciphertext, b"other").unwrap();
        assert!(!refused.authenticated);
        assert_eq!(refused.plaintext, Vec::<u8>::new());

        let malformed = open(&[0; 15], b"aad").unwrap_err();
        assert_eq!(malformed.code, i32::from(ErrorCode::InvalidArgument));
        assert!(malformed.message.contains("ciphertext is too short"));
    }

    #[test]
    fn wrap_dek_reports_each_refusal_and_wraps_in_request_order() {
        let (public_key, secret_key) = key_pair();
        let dek = pattern(32, 17, 5);
        let refusal = |response: &WrapDekResponse| {
            assert_eq!(response.wrapped, Vec::new());
            (response.refusal(), response.refused_recipient_index)
        };
        assert_eq!(
            refusal(&wrap(&[], vec![recipient(&public_key)])),
            (WrapDekRefusal::EmptyKey, 0)
        );
        assert_eq!(
            refusal(&wrap(&dek, vec![])),
            (WrapDekRefusal::NoRecipients, 0)
        );
        assert_eq!(
            refusal(&wrap(
                &dek,
                vec![recipient(&public_key), recipient(&public_key[1..])]
            )),
            (WrapDekRefusal::PublicKeyLength, 1)
        );
        assert_eq!(
            refusal(&wrap(
                &dek,
                vec![recipient(&public_key), recipient(&public_key)]
            )),
            (WrapDekRefusal::DuplicateRecipient, 0)
        );

        let invalid_key = rpc_call::<_, WrapDekResponse>(
            &format!("{SERVICE}/WrapDek"),
            &WrapDekRequest {
                dek: dek.clone(),
                recipients: vec![recipient(&[0xff; 1568])],
            },
        )
        .unwrap_err();
        assert_eq!(invalid_key.code, i32::from(ErrorCode::InvalidArgument));
        assert!(
            invalid_key
                .message
                .contains("invalid ML-KEM-1024 public key")
        );

        let wrapped = wrap(&dek, vec![recipient(&public_key)]);
        assert_eq!(wrapped.refusal(), WrapDekRefusal::Unspecified);
        assert_eq!(wrapped.wrapped.len(), 1);
        let opened = unwrap(wrapped.wrapped.clone(), &secret_key);
        assert_eq!(opened.refusal(), UnwrapDekRefusal::Unspecified);
        assert_eq!(opened.dek, dek);
    }

    #[test]
    fn unwrap_dek_reports_each_refusal_without_a_key() {
        let (public_key, secret_key) = key_pair();
        let entry = wrap(&pattern(32, 17, 5), vec![recipient(&public_key)])
            .wrapped
            .remove(0);
        let refusal = |recipients: Vec<WrappedDek>, secret_key: &[u8]| {
            let response = unwrap(recipients, secret_key);
            assert_eq!(response.dek, Vec::<u8>::new());
            response.refusal()
        };
        assert_eq!(
            refusal(vec![entry.clone()], &secret_key[1..]),
            UnwrapDekRefusal::SecretKeyLength
        );
        assert_eq!(
            refusal(vec![], &secret_key),
            UnwrapDekRefusal::NoMatchingRecipient
        );
        let mut short_ciphertext = entry.clone();
        short_ciphertext.kem_ciphertext.pop();
        assert_eq!(
            refusal(vec![short_ciphertext], &secret_key),
            UnwrapDekRefusal::KemCiphertextLength
        );
        let mut short_wrap = entry.clone();
        short_wrap.wrapped_key.truncate(15);
        assert_eq!(
            refusal(vec![short_wrap], &secret_key),
            UnwrapDekRefusal::WrappedKeyTooShort
        );
        let mut tampered = entry;
        tampered.wrapped_key[0] ^= 0x01;
        assert_eq!(
            refusal(vec![tampered], &secret_key),
            UnwrapDekRefusal::AuthenticationFailed
        );
    }

    #[test]
    fn content_key_wraps_open_only_under_their_associated_data() {
        let (public_key, secret_key) = key_pair();
        let content_key = pattern(32, 3, 42);
        let wrapped: WrapContentKeyResponse = rpc_call(
            &format!("{SERVICE}/WrapContentKey"),
            &WrapContentKeyRequest {
                public_key,
                encapsulation_seed: pattern(32, 5, 9),
                content_key: content_key.clone(),
                associated_data: b"binding".to_vec(),
            },
        )
        .unwrap();
        let open = |associated_data: &[u8]| {
            rpc_call::<_, UnwrapContentKeyResponse>(
                &format!("{SERVICE}/UnwrapContentKey"),
                &UnwrapContentKeyRequest {
                    secret_key: secret_key.clone(),
                    kem_ciphertext: wrapped.kem_ciphertext.clone(),
                    wrapped_key: wrapped.wrapped_key.clone(),
                    associated_data: associated_data.to_vec(),
                },
            )
            .unwrap()
        };
        let opened = open(b"binding");
        assert!(opened.authenticated);
        assert_eq!(opened.content_key, content_key);

        let refused = open(b"other binding");
        assert!(!refused.authenticated);
        assert_eq!(refused.content_key, Vec::<u8>::new());
    }
}
