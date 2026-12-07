//! `HashService`: SHA-256, HMAC-SHA256, and HKDF-SHA256.

use tearleads_proto::v1::{
    HashServiceHandler, HkdfSha256Request, HkdfSha256Response, HmacSha256Request,
    HmacSha256Response, Sha256Request, Sha256Response, Sha256StreamFinalizeRequest,
    Sha256StreamFinalizeResponse, Sha256StreamUpdateRequest, Sha256StreamUpdateResponse,
};

use crate::{CoreError, hash};

pub(super) struct HashHandler;

impl HashServiceHandler for HashHandler {
    type Error = CoreError;

    fn sha256(&self, request: Sha256Request) -> Result<Sha256Response, Self::Error> {
        Ok(Sha256Response {
            digest: hash::sha256_bytes(&request.data).to_vec(),
        })
    }

    fn sha256_stream_update(
        &self,
        request: Sha256StreamUpdateRequest,
    ) -> Result<Sha256StreamUpdateResponse, Self::Error> {
        let state = hash::sha256_stream_update(&request.state, &request.data)?;
        Ok(Sha256StreamUpdateResponse {
            state: state.to_vec(),
        })
    }

    fn sha256_stream_finalize(
        &self,
        request: Sha256StreamFinalizeRequest,
    ) -> Result<Sha256StreamFinalizeResponse, Self::Error> {
        let digest = hash::sha256_stream_finalize(&request.state, &request.data)?;
        Ok(Sha256StreamFinalizeResponse {
            digest: digest.to_vec(),
        })
    }

    fn hmac_sha256(&self, request: HmacSha256Request) -> Result<HmacSha256Response, Self::Error> {
        let tag = hash::hmac_sha256(&request.key, &request.data)?;
        Ok(HmacSha256Response { tag: tag.to_vec() })
    }

    fn hkdf_sha256(&self, request: HkdfSha256Request) -> Result<HkdfSha256Response, Self::Error> {
        let length = usize::try_from(request.length).map_err(|_| {
            CoreError::InvalidArgument("HKDF-SHA256 output must be at most 8160 bytes".to_owned())
        })?;
        let okm = hash::hkdf_sha256(&request.ikm, &request.salt, &request.info, length)?;
        Ok(HkdfSha256Response { okm: okm.to_vec() })
    }
}

#[cfg(test)]
mod tests {
    use tearleads_proto::v1::ErrorCode;

    use super::*;
    use crate::encode_lower_hex;
    use crate::handlers::testing::rpc_call;

    #[test]
    fn sha256_round_trips_one_shot_and_streamed() {
        let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let one_shot: Sha256Response = rpc_call(
            "tearleads.core.v1.HashService/Sha256",
            &Sha256Request {
                data: b"abc".to_vec(),
            },
        )
        .unwrap();
        assert_eq!(encode_lower_hex(&one_shot.digest), digest);

        let started: Sha256StreamUpdateResponse = rpc_call(
            "tearleads.core.v1.HashService/Sha256StreamUpdate",
            &Sha256StreamUpdateRequest {
                state: Vec::new(),
                data: b"a".to_vec(),
            },
        )
        .unwrap();
        let streamed: Sha256StreamFinalizeResponse = rpc_call(
            "tearleads.core.v1.HashService/Sha256StreamFinalize",
            &Sha256StreamFinalizeRequest {
                state: started.state.clone(),
                data: b"bc".to_vec(),
            },
        )
        .unwrap();
        assert_eq!(encode_lower_hex(&streamed.digest), digest);
    }

    #[test]
    fn sha256_stream_reports_a_malformed_state_as_invalid_argument() {
        let err = rpc_call::<_, Sha256StreamUpdateResponse>(
            "tearleads.core.v1.HashService/Sha256StreamUpdate",
            &Sha256StreamUpdateRequest {
                state: vec![0; 7],
                data: Vec::new(),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
        assert!(err.message.contains("must be empty or 104 bytes"));

        let err = rpc_call::<_, Sha256StreamFinalizeResponse>(
            "tearleads.core.v1.HashService/Sha256StreamFinalize",
            &Sha256StreamFinalizeRequest {
                state: vec![0xff; 104],
                data: Vec::new(),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
    }

    #[test]
    fn hmac_sha256_round_trips_rfc_4231_test_case_2() {
        let resp: HmacSha256Response = rpc_call(
            "tearleads.core.v1.HashService/HmacSha256",
            &HmacSha256Request {
                key: b"Jefe".to_vec(),
                data: b"what do ya want for nothing?".to_vec(),
            },
        )
        .unwrap();
        assert_eq!(
            encode_lower_hex(&resp.tag),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn hkdf_sha256_round_trips_rfc_5869_test_case_1_and_bounds_length() {
        let request = |length| HkdfSha256Request {
            ikm: vec![0x0b; 22],
            salt: (0x00..=0x0c).collect(),
            info: (0xf0..=0xf9).collect(),
            length,
        };
        let resp: HkdfSha256Response =
            rpc_call("tearleads.core.v1.HashService/HkdfSha256", &request(42)).unwrap();
        assert_eq!(
            encode_lower_hex(&resp.okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );

        for length in [8161, u32::MAX] {
            let err = rpc_call::<_, HkdfSha256Response>(
                "tearleads.core.v1.HashService/HkdfSha256",
                &request(length),
            )
            .unwrap_err();
            assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
            assert!(err.message.contains("at most 8160 bytes"));
        }
    }
}
